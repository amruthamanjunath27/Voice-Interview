from flask import Flask, render_template, request, jsonify, session, redirect, Response
from flask_socketio import SocketIO, emit
from typing import Union, Tuple
import os
import json
import requests
from datetime import datetime
import secrets
from dotenv import load_dotenv
from azure.storage.blob import BlobServiceClient
from azure.data.tables import TableServiceClient
from azure.core.credentials import AzureKeyCredential, AzureNamedKeyCredential
from azure.search.documents import SearchClient
from models import JobDescription, Candidate, User
from voice_handler import StreamingVoiceProcessor, VoiceErrorHandler
from websocket_handler import WebSocketVoiceHandler
import time
import logging
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
import hashlib
import threading
from concurrent.futures import as_completed

load_dotenv()

app = Flask(__name__)
_secret = os.getenv('FLASK_SECRET_KEY')
if not _secret:
    # Generate a random key for this process — sessions won't survive restarts.
    # In production, always set FLASK_SECRET_KEY in App Service Configuration.
    logger_startup = logging.getLogger('startup')
    logger_startup.warning('FLASK_SECRET_KEY not set — generating ephemeral key. Sessions will break on restart.')
    _secret = secrets.token_hex(32)

app.secret_key = _secret
app.config['SECRET_KEY']            = _secret
app.config['SESSION_COOKIE_SECURE']   = os.getenv('FLASK_ENV', 'production') == 'production'
app.config['SESSION_COOKIE_HTTPONLY'] = True
app.config['SESSION_COOKIE_SAMESITE'] = 'Lax'
app.config['PERMANENT_SESSION_LIFETIME'] = 86400  # 24 hours
# Auto-select async_mode:
#   Windows local dev  → threading  (eventlet is Linux-only)
#   Azure / Linux      → eventlet   (installed via requirements.txt)
#   Override anytime   → set SOCKETIO_ASYNC_MODE env var
import platform

_CORS_ORIGINS = os.getenv('CORS_ORIGINS', '*')

def _pick_async_mode():
    override = os.getenv('SOCKETIO_ASYNC_MODE')
    if override:
        return override
    if platform.system() == 'Windows':
        return 'threading'
    try:
        import eventlet  # noqa
        return 'eventlet'
    except ImportError:
        return 'threading'

_async_mode = _pick_async_mode()

socketio = SocketIO(
    app,
    cors_allowed_origins=_CORS_ORIGINS,
    async_mode=_async_mode,
    ping_timeout=60,
    ping_interval=25,
    logger=False,
    engineio_logger=False
)

# ── Production logging ───────────────────────────────────────────────────────
# Azure App Service captures stdout/stderr. Use structured JSON-friendly format.
_log_level = getattr(logging, os.getenv('LOG_LEVEL', 'INFO').upper(), logging.INFO)
logging.basicConfig(
    level=_log_level,
    format='%(asctime)s [%(levelname)s] %(name)s: %(message)s',
    datefmt='%Y-%m-%dT%H:%M:%S'
)
logger = logging.getLogger(__name__)
# Suppress noisy third-party loggers in production
logging.getLogger('azure').setLevel(logging.WARNING)
logging.getLogger('urllib3').setLevel(logging.WARNING)
logging.getLogger('werkzeug').setLevel(logging.WARNING)

# Performance Configuration
OPENAI_TIMEOUT  = 60
SPEECH_TIMEOUT  = 30
ANSWER_TIME_LIMIT = int(os.getenv('ANSWER_TIME_LIMIT', '300'))

# Thread pool for parallel Azure Storage reads and parallel OpenAI calls.
# 50 concurrent users × 2 parallel calls = 100 peak threads needed.
# Set to 30 — tasks queue briefly at peak rather than exhausting memory.
executor = ThreadPoolExecutor(max_workers=int(os.getenv('EXECUTOR_MAX_WORKERS', '30')))

# Persistent HTTP session — reuses TCP connections to Azure OpenAI across requests.
# Without this, every call_azure_openai() opens a new TCP handshake (~50-150ms overhead).
import requests as _requests_lib
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

_http_session = _requests_lib.Session()
_adapter = HTTPAdapter(
    pool_connections=20,   # one pool per host — Azure OpenAI + Speech are 2 hosts
    pool_maxsize=50,       # max connections kept alive per pool
    max_retries=Retry(total=0, raise_on_status=False)  # retries handled at app level
)
_http_session.mount('https://', _adapter)

# In-memory caches — avoids repeated Azure Storage round-trips
_candidates_cache      = {'data': None, 'ts': 0}
_candidates_cache_lock = threading.Lock()
_jd_cache              = {'data': None, 'ts': 0}
_jd_cache_lock         = threading.Lock()
CACHE_TTL = 30  # seconds — 30s is fresh enough for dashboards, reduces Storage reads under load

def _cache_get(cache):
    if cache['data'] is not None and (time.time() - cache['ts']) < CACHE_TTL:
        return cache['data']
    return None

def _cache_set(cache, data):
    cache['data'] = data
    cache['ts']   = time.time()

def _cache_invalidate(cache):
    cache['data'] = None
    cache['ts']   = 0

# Initialize voice handlers
voice_processor = None
ws_voice_handler = None

# Azure credentials from environment variables
AZURE_OPENAI_KEY = os.getenv('AZURE_OPENAI_KEY')
AZURE_OPENAI_ENDPOINT = os.getenv('AZURE_OPENAI_ENDPOINT', 'https://alavatar.openai.azure.com/')
AZURE_OPENAI_DEPLOYMENT = os.getenv('AZURE_OPENAI_DEPLOYMENT', 'gpt-35-turbo')
AZURE_SPEECH_KEY = os.getenv('AZURE_SPEECH_KEY')
AZURE_SPEECH_REGION = os.getenv('AZURE_SPEECH_REGION', 'eastus')
AZURE_STORAGE_ACCOUNT = os.getenv('AZURE_STORAGE_ACCOUNT')
AZURE_STORAGE_KEY = os.getenv('AZURE_STORAGE_KEY')
AZURE_SEARCH_ENDPOINT = os.getenv('AZURE_SEARCH_ENDPOINT')
AZURE_SEARCH_KEY = os.getenv('AZURE_SEARCH_KEY')
AZURE_SEARCH_INDEX = os.getenv('AZURE_SEARCH_INDEX')

# Initialize Azure AI Search client
search_client = None
if AZURE_SEARCH_ENDPOINT and AZURE_SEARCH_KEY and AZURE_SEARCH_INDEX:
    search_client = SearchClient(
        endpoint=AZURE_SEARCH_ENDPOINT,
        index_name=AZURE_SEARCH_INDEX,
        credential=AzureKeyCredential(AZURE_SEARCH_KEY)
    )

# ── Scoring Configuration — persisted to Azure Blob Storage ──────────────────
# Admins update this via the portal. Changes survive server restarts.
# Falls back to env vars / hard defaults when storage is unavailable.

_SETTINGS_CONTAINER = 'settings'
_SETTINGS_BLOB      = 'scoring-config.json'

_DEFAULT_SCORING_CONFIG = {
    'hiring_thresholds': {
        'HIRE':    float(os.getenv('THRESHOLD_HIRE',    '80')),
        'CONSIDER': float(os.getenv('THRESHOLD_CONSIDER', '60')),
        'REJECT':  0
    },
    'scoring_framework': {
        'parameters': {
            'technical_accuracy': {
                'weight':      float(os.getenv('WEIGHT_TECHNICAL',       '0.30')),
                'description': 'Correctness and depth of technical knowledge',
                'label':       'Technical Accuracy'
            },
            'communication': {
                'weight':      float(os.getenv('WEIGHT_COMMUNICATION',   '0.20')),
                'description': 'Clarity, structure, and articulation of ideas',
                'label':       'Communication'
            },
            'jd_relevance': {
                'weight':      float(os.getenv('WEIGHT_JD_RELEVANCE',    '0.25')),
                'description': 'Alignment with job description requirements',
                'label':       'JD Relevance'
            },
            'problem_solving': {
                'weight':      float(os.getenv('WEIGHT_PROBLEM_SOLVING', '0.15')),
                'description': 'Analytical thinking and approach to problems',
                'label':       'Problem Solving'
            },
            'confidence': {
                'weight':      float(os.getenv('WEIGHT_CONFIDENCE',      '0.10')),
                'description': 'Delivery confidence and self-assurance',
                'label':       'Confidence'
            }
        }
    }
}


def _load_scoring_config_from_storage() -> dict:
    """Load scoring config from Azure Blob. Returns defaults on any error."""
    try:
        if not blob_service_client:
            return _DEFAULT_SCORING_CONFIG
        blob = blob_service_client.get_blob_client(
            container=_SETTINGS_CONTAINER, blob=_SETTINGS_BLOB
        )
        data = json.loads(blob.download_blob().readall())
        logger.info("Scoring config loaded from Azure Storage")
        return data
    except Exception:
        logger.info("No saved scoring config found — using defaults")
        return _DEFAULT_SCORING_CONFIG


def _save_scoring_config_to_storage(config: dict) -> bool:
    """Persist scoring config to Azure Blob. Returns True on success."""
    try:
        if not blob_service_client:
            logger.warning("Storage not available — scoring config NOT persisted")
            return False
        # Ensure container exists
        try:
            blob_service_client.create_container(_SETTINGS_CONTAINER)
        except Exception:
            pass
        blob = blob_service_client.get_blob_client(
            container=_SETTINGS_CONTAINER, blob=_SETTINGS_BLOB
        )
        blob.upload_blob(json.dumps(config, indent=2), overwrite=True)
        logger.info("Scoring config saved to Azure Storage")
        return True
    except Exception as e:
        logger.error(f"Failed to save scoring config: {e}")
        return False


# Runtime state — loaded from storage at startup, updated via admin portal
_scoring_config: dict = {}

def _get_config() -> dict:
    """Always return the live in-memory config."""
    return _scoring_config

def get_hiring_thresholds() -> dict:
    return _get_config().get('hiring_thresholds', _DEFAULT_SCORING_CONFIG['hiring_thresholds'])

def get_scoring_framework() -> dict:
    return _get_config().get('scoring_framework', _DEFAULT_SCORING_CONFIG['scoring_framework'])

# NOTE: Use get_hiring_thresholds() and get_scoring_framework() everywhere.
# property() does not work at module level — do not use HIRING_THRESHOLDS directly.

# Initialize Blob Service Client
if not AZURE_STORAGE_ACCOUNT or not AZURE_STORAGE_KEY:
    logger.warning("Azure Storage credentials not configured - using mock storage")
    blob_service_client = None
    table_service_client = None
else:
    blob_service_client = BlobServiceClient(
        account_url=f"https://{AZURE_STORAGE_ACCOUNT}.blob.core.windows.net",
        credential=AZURE_STORAGE_KEY
    )
    table_credential = AzureNamedKeyCredential(AZURE_STORAGE_ACCOUNT, AZURE_STORAGE_KEY)
    table_service_client = TableServiceClient(
        endpoint=f"https://{AZURE_STORAGE_ACCOUNT}.table.core.windows.net",
        credential=table_credential
    )

report_container = 'report'

# Initialize models
if blob_service_client and table_service_client:
    jd_model = JobDescription(blob_service_client)
    candidate_model = Candidate(blob_service_client)
    user_model = User(table_service_client)
else:
    jd_model = None
    candidate_model = None
    user_model = None

# Load scoring config from storage (must happen after blob_service_client is set)
_scoring_config = _load_scoring_config_from_storage()

# Admin credentials — password is hashed at startup so it is never compared as plaintext.
ADMIN_USERNAME = os.getenv('ADMIN_USERNAME', 'admin')
_raw_admin_pw  = os.getenv('ADMIN_PASSWORD', 'admin123')

from werkzeug.security import generate_password_hash as _gph, check_password_hash as _cph
_ADMIN_PASSWORD_HASH = _gph(_raw_admin_pw)
del _raw_admin_pw  # do not keep the raw value in memory

# HR Users (format: username:password,username:password)
# Passwords are hashed at startup — never stored or compared as plaintext.
HR_USERS = {}
hr_users_str = os.getenv('HR_USERS', '')
if hr_users_str:
    for user_pair in hr_users_str.split(','):
        if ':' in user_pair:
            _u, _p = user_pair.split(':', 1)
            HR_USERS[_u.strip()] = _gph(_p.strip())

# Initialize voice processing handlers
if AZURE_SPEECH_KEY and AZURE_SPEECH_REGION:
    try:
        voice_processor = StreamingVoiceProcessor(AZURE_SPEECH_KEY, AZURE_SPEECH_REGION)
        # FIX: pass socketio so recognition callbacks can emit back to the correct client room
        ws_voice_handler = WebSocketVoiceHandler(voice_processor, socketio)
        logger.info("Voice handlers initialized successfully")
    except Exception as e:
        logger.warning(f"Voice handlers initialization failed: {e}")

def call_azure_openai(prompt, use_json=True, temperature=0.3, max_tokens=800):
    try:
        url = f"{AZURE_OPENAI_ENDPOINT}openai/deployments/{AZURE_OPENAI_DEPLOYMENT}/chat/completions?api-version=2024-08-01-preview"
        headers = {
            'Content-Type': 'application/json',
            'api-key': AZURE_OPENAI_KEY
        }
        body = {
            'messages': [{'role': 'user', 'content': prompt}],
            'temperature': temperature,
            'max_tokens': max_tokens,
        }
        if use_json:
            body['response_format'] = {'type': 'json_object'}
        
        start_time = time.time()
        response = _http_session.post(url, headers=headers, json=body, timeout=OPENAI_TIMEOUT)
        response.raise_for_status()
        elapsed = time.time() - start_time
        logger.info(f"Azure OpenAI API call completed in {elapsed:.2f}s")
        
        data = response.json()
        content = data['choices'][0]['message']['content']
        return json.loads(content) if use_json else content
    except requests.Timeout:
        logger.error(f"Azure OpenAI timeout after {OPENAI_TIMEOUT}s")
        raise Exception(f"Azure OpenAI timeout after {OPENAI_TIMEOUT}s")
    except (requests.RequestException, KeyError, json.JSONDecodeError) as e:
        raise Exception(f"Azure OpenAI API error: {str(e)}")

@app.route('/')
def index():
    return render_template('welcome.html')

@app.route('/interview')
def interview():
    if not session.get('user'):
        return redirect('/login')
    return render_template('index.html')

@app.route('/voice-interview')
def voice_interview():
    # FIX: added auth guard — this was the only interview route without one
    if not session.get('user'):
        return redirect('/login')
    return render_template('index.html')

@app.route('/admin')
def admin():
    if not session.get('user'):
        return redirect('/login')
    if session.get('role') != 'admin':
        return redirect('/hr/dashboard')
    return render_template('admin.html')

@app.route('/admin/jd')
def admin_jd():
    if not session.get('user') or session.get('role') != 'admin':
        return redirect('/login')
    return render_template('admin_jd.html')

@app.route('/admin/dashboard')
def admin_dashboard():
    if not session.get('user') or session.get('role') != 'admin':
        return redirect('/login')
    return render_template('dashboard.html')

@app.route('/hr/dashboard')
def hr_dashboard():
    if not session.get('user'):
        return redirect('/login')
    return render_template('hr_dashboard.html')

@app.route('/login')
def login():
    return render_template('login.html')

@app.route('/hr/register')
def hr_register():
    return render_template('hr_register.html')

@app.route('/admin/hr-access')
def admin_hr_access():
    if not session.get('user') or session.get('role') != 'admin':
        return redirect('/login')
    return render_template('hr_access.html')

@app.route('/admin/scoring-config')
def admin_scoring_config():
    """Scoring configuration page — admin only."""
    if not session.get('user') or session.get('role') != 'admin':
        return redirect('/login')
    return render_template('scoring_config.html')

@app.route('/logout')
def logout():
    username = session.get('user')
    if username:
        log_activity(username, 'logout')
    session.clear()
    return redirect('/')

@app.route('/api/current-user', methods=['GET'])
def get_current_user():
    if session.get('user'):
        return jsonify({
            'username': session.get('user'),
            'role': session.get('role')
        })
    return jsonify({'error': 'Not logged in'}), 401

@app.route('/api/generate-questions', methods=['POST'])
def generate_questions():
    if not session.get('user'):
        return jsonify({'error': 'Unauthorized'}), 401
    try:
        start_time     = time.time()
        data           = request.json or {}
        jd             = data.get('jd', '').strip()
        jd_title       = data.get('jd_title', '').strip()
        candidate_name = data.get('candidate_name', '').strip()
        question_type  = data.get('questionType', 'Technical')
        years          = float(data.get('years', 0)) if data.get('years') else 0

        if not jd or not question_type:
            return jsonify({'error': 'Missing required parameters'}), 400

        logger.info(f"Question generation: role='{jd_title}' | {years} yrs | type={question_type}")

        # Derive experience band from years — ignore whatever level string was sent.
        # Previously the level was hardcoded to 'Intermediate' in the frontend,
        # making every candidate get the same depth regardless of experience.
        if years < 2:
            level_key  = 'Entry'
            depth_note = (
                f"The candidate has {years} year(s) of experience — BEGINNER level. "
                "Ask about fundamental concepts, definitions, and basic practical usage "
                "directly from the JD tech stack. Do NOT ask about architecture, "
                "system design, or senior-level trade-offs."
            )
        elif years < 5:
            level_key  = 'Mid'
            depth_note = (
                f"The candidate has {years} years — MID-LEVEL. "
                "Ask about real-world application, design patterns, debugging, and "
                "moderate complexity problem-solving using the JD technologies. "
                "Avoid purely beginner questions and high-level org architecture."
            )
        elif years < 9:
            level_key  = 'Senior'
            depth_note = (
                f"The candidate has {years} years — SENIOR level. "
                "Ask about system design, scalability, performance optimisation, "
                "architectural decisions, and complex trade-offs specific to the JD domain. "
                "Questions should genuinely challenge an expert."
            )
        else:
            level_key  = 'Principal'
            depth_note = (
                f"The candidate has {years} years — PRINCIPAL / STAFF level. "
                "Ask about org-wide technical strategy, cross-team architecture, "
                "build-vs-buy decisions, large-scale system design, and technical leadership "
                "within the domain described in the JD."
            )

        # Azure AI Search for domain-specific context
        rag_context = ""
        if search_client:
            try:
                results     = search_client.search(f"{jd} {level_key} {question_type}", top=3)
                rag_context = "\n".join([doc.get('content', '') for doc in results])
            except Exception:
                pass

        import random, hashlib
        # JD fingerprint ensures that different JDs always produce different questions
        # even at the same experience level.
        jd_hash     = int(hashlib.md5(jd.encode()).hexdigest()[:6], 16)
        random_seed = (jd_hash + int(years * 100) + random.randint(100, 999)) % 99999

        is_coding   = 'coding' in question_type.lower()
        coding_block = ""
        if is_coding:
            coding_block = f"""
CODING QUESTIONS — Q7 and Q8 MUST be hands-on coding problems:
  - Derive directly from the technical skills listed in the JD.
  - Format: "Write a function that...", "Implement...", "Given this input, write code to..."
  - Solvable in 10-15 minutes at {years}-year experience level.
  - category must be "coding" for both.
"""

        prompt = f"""You are an expert technical interviewer conducting a real interview.
Generate 8 interview questions UNIQUELY tailored to the role, JD, and experience below.
Generic questions that could apply to any role are NOT acceptable.

══════════════════════════════════════════════════════════════
ROLE BEING INTERVIEWED FOR : {jd_title or 'Not specified'}
CANDIDATE NAME             : {candidate_name or 'Not specified'}
INTERVIEW TYPE             : {question_type}
EXPERIENCE                 : {years} years  ({level_key})
SEED                       : {random_seed}
══════════════════════════════════════════════════════════════
JOB DESCRIPTION:
{jd[:2000]}
══════════════════════════════════════════════════════════════
{f'KNOWLEDGE BASE CONTEXT:{chr(10)}{rag_context[:500]}' if rag_context else ''}

EXPERIENCE CALIBRATION:
{depth_note}

YOUR PROCESS:
Step 1 — Read the JD and role title carefully. Extract:
  (a) Core technologies, frameworks, languages explicitly named
  (b) Day-to-day responsibilities tied to the role "{jd_title}"
  (c) Domain / industry context (e.g. fintech, SRE, data engineering, DevOps)
  (d) Tools, platforms, or methodologies mentioned

Step 2 — For EACH of the 8 questions:
  • Pick ONE specific skill or responsibility extracted above as the anchor.
  • Frame the question around that anchor, calibrated to {years} years depth.
  • No two questions may share the same anchor or topic cluster.
  • The question must feel like it was written specifically for someone applying
    to be a "{jd_title}" with {years} years of experience — not a random CS question.

QUESTION PLAN (8 total):
  Q1–Q3  Easy     tier 1  category: theoretical
  Q4–Q6  Medium   tier 2  category: theoretical
  Q7–Q8  Advanced tier 3  category: {'coding' if is_coding else 'theoretical'}
{coding_block}
STRICT RULES:
  1. Every question MUST reference something SPECIFIC from this JD and role — not generic CS theory.
  2. No two questions may cover the same topic cluster.
  3. Difficulty must truly reflect {years} years of experience.
  4. Do not repeat question patterns (e.g. do not ask "explain X" twice).
  5. Questions must sound like a real senior interviewer speaking conversationally.

Respond ONLY with valid JSON, no markdown, no commentary:
{{
  "questions": [
    {{"question": "...", "difficulty": "Easy",     "topic": "<JD-specific topic>", "topicCluster": "<cluster>", "tier": 1, "category": "theoretical"}},
    {{"question": "...", "difficulty": "Easy",     "topic": "<JD-specific topic>", "topicCluster": "<cluster>", "tier": 1, "category": "theoretical"}},
    {{"question": "...", "difficulty": "Easy",     "topic": "<JD-specific topic>", "topicCluster": "<cluster>", "tier": 1, "category": "theoretical"}},
    {{"question": "...", "difficulty": "Medium",   "topic": "<JD-specific topic>", "topicCluster": "<cluster>", "tier": 2, "category": "theoretical"}},
    {{"question": "...", "difficulty": "Medium",   "topic": "<JD-specific topic>", "topicCluster": "<cluster>", "tier": 2, "category": "theoretical"}},
    {{"question": "...", "difficulty": "Medium",   "topic": "<JD-specific topic>", "topicCluster": "<cluster>", "tier": 2, "category": "theoretical"}},
    {{"question": "...", "difficulty": "Advanced", "topic": "<JD-specific topic>", "topicCluster": "<cluster>", "tier": 3, "category": "{'coding' if is_coding else 'theoretical'}"}},
    {{"question": "...", "difficulty": "Advanced", "topic": "<JD-specific topic>", "topicCluster": "<cluster>", "tier": 3, "category": "{'coding' if is_coding else 'theoretical'}"}}
  ]
}}"""

        result    = call_azure_openai(prompt)
        questions = result.get('questions', [])

        ts = datetime.now().timestamp()
        for i, q in enumerate(questions):
            q['id']       = f"q_{ts}_{i}_{random_seed}"
            q['category'] = q.get('category', 'theoretical')

        logger.info(f"Questions generated in {time.time()-start_time:.2f}s — level={level_key}, seed={random_seed}")
        return jsonify({'questions': questions})

    except Exception as e:
        logger.error(f"Question generation error: {str(e)}")
        return jsonify({'error': str(e)}), 500

@app.route('/api/evaluate-response', methods=['POST'])
def evaluate_response():
    if not session.get('user'):
        return jsonify({'error': 'Unauthorized'}), 401
    try:
        data = request.json or {}
        question = data.get('question')
        answer = data.get('answer')
        jd = data.get('jd', '')
        duration = data.get('duration', 0)  # Answer duration in seconds
        
        if not question or not answer:
            return jsonify({'error': 'Missing required parameters'}), 400
        
        # Check if answer exceeded time limit
        if duration > ANSWER_TIME_LIMIT:
            logger.warning(f"Answer exceeded time limit: {duration}s > {ANSWER_TIME_LIMIT}s")
            return jsonify({
                'error': 'Answer time limit exceeded',
                'duration': duration,
                'limit': ANSWER_TIME_LIMIT
            }), 400
        
        # Use structured scoring framework
        evaluation = evaluate_with_framework(question, answer, jd)
        evaluation['duration'] = duration
        return jsonify(evaluation)
    except Exception as e:
        logger.error(f"Evaluation error: {str(e)}")
        return jsonify({'error': str(e)}), 500

# Phrases that indicate a skipped/empty answer — should score zero
_SKIP_PHRASES = {
    'skipped by candidate', 'skip', "i don't know", 'i dont know',
    'no idea', 'not sure', 'pass', 'next', 'i have no idea',
    "i can't answer", 'i cannot answer', 'no answer'
}

def _is_empty_answer(answer: str) -> bool:
    """Return True if the answer is blank, too short, or a skip phrase."""
    if not answer:
        return True
    cleaned = answer.strip().lower()
    if len(cleaned) < 10:
        return True
    # Starts with a known skip phrase
    if any(cleaned.startswith(p) for p in _SKIP_PHRASES):
        return True
    # Exact match
    if cleaned in _SKIP_PHRASES:
        return True
    # Code-submitted placeholder
    if cleaned.startswith('[code submitted'):
        return False  # Code answers are valid — let them through
    # Fewer than 4 real words means not a genuine answer
    words = [w for w in cleaned.split() if len(w) > 1]
    if len(words) < 4:
        return True
    return False


def evaluate_with_framework(question, answer, jd=''):
    """Evaluate response using structured scoring framework"""

    # FIX: Detect empty / skipped answers before calling OpenAI.
    # OpenAI is generous — it scores blank answers around 4-6 out of 10.
    # We must catch these here and return zero.
    if _is_empty_answer(answer):
        logger.info(f"Empty/skipped answer detected — returning zero score")
        return {
            'score': 0,
            'skipped': True,
            'scoreBreakdown': {
                'parameters': {
                    'technical_accuracy': 0, 'communication': 0,
                    'jd_relevance': 0, 'problem_solving': 0, 'confidence': 0
                },
                'weights': {k: v['weight'] for k, v in get_scoring_framework()['parameters'].items()},
                'weightedScore': 0
            },
            'feedback': 'No answer was provided for this question.',
            'follow_up': ''
        }

    try:
        params = get_scoring_framework()['parameters']
        param_names = list(params.keys())

        prompt = f"""Evaluate this interview response using a structured scoring framework.

Question: "{question}"
Answer: "{answer}"
Job Description Context: "{jd[:500] if jd else 'Not provided'}"

IMPORTANT: If the answer is vague, irrelevant, or clearly does not address the question,
scores MUST reflect that — do not give partial credit for non-answers.
A score of 0 means completely unanswered. A score of 10 means excellent.

Score each parameter from 0-10:

1. Technical Accuracy ({params['technical_accuracy']['weight']*100}%): {params['technical_accuracy']['description']}
2. Communication ({params['communication']['weight']*100}%): {params['communication']['description']}
3. JD Relevance ({params['jd_relevance']['weight']*100}%): {params['jd_relevance']['description']}
4. Problem Solving ({params['problem_solving']['weight']*100}%): {params['problem_solving']['description']}
5. Confidence ({params['confidence']['weight']*100}%): {params['confidence']['description']}

Respond with JSON:
{{
  "scores": {{
    "technical_accuracy": <0-10>,
    "communication": <0-10>,
    "jd_relevance": <0-10>,
    "problem_solving": <0-10>,
    "confidence": <0-10>
  }},
  "feedback": "Brief overall feedback",
  "follow_up": "Optional follow-up question"
}}"""

        result = call_azure_openai(prompt, max_tokens=250, temperature=0.1)
        scores = result.get('scores', {})

        # FIX: default missing scores to 0 not 5 — unknown ≠ average
        weighted_score = sum([
            scores.get(param, 0) * params[param]['weight']
            for param in param_names
        ])

        final_score = round(weighted_score, 1)

        return {
            'score': final_score,
            'skipped': False,
            'scoreBreakdown': {
                'parameters': scores,
                'weights': {k: v['weight'] for k, v in params.items()},
                'weightedScore': final_score
            },
            'feedback': result.get('feedback', ''),
            'follow_up': result.get('follow_up', '')
        }
    except Exception as e:
        logger.error(f"evaluate_with_framework error: {e}")
        # FIX: fallback is 0 not 5 — a failed evaluation should not boost scores
        return {
            'score': 0,
            'skipped': False,
            'scoreBreakdown': {'error': str(e)},
            'feedback': 'Evaluation could not be completed.',
            'follow_up': ''
        }

@app.route('/api/generate-report', methods=['POST'])
def generate_report():
    if not session.get('user'):
        return jsonify({'error': 'Unauthorized'}), 401
    try:
        data = request.json or {}
        history = data.get('history', [])
        jd = data.get('jd', '')
        hr_name = data.get('hr_name', 'Unknown')

        # FIX 2: Reject empty history — no questions answered at all
        if not history:
            return jsonify({
                'error': 'No interview history provided.',
                'overallScore': 0,
                'summary': 'No questions were answered during this interview.',
                'strengths': [],
                'weaknesses': ['No answers provided'],
                'recommendation': 'No Hire',
                'relevanceScore': {
                    'total': 0,
                    'breakdown': {'interviewPerformance': 0, 'jdMatch': 0, 'skillGap': 0},
                    'recommendation': {
                        'category': 'REJECT',
                        'confidence': 'High',
                        'score': 0,
                        'reasoning': 'No answers were recorded for this interview.'
                    }
                }
            }), 200

        # FIX 2b: Separate real answers from skipped ones for honest scoring
        answered = [
            t for t in history
            if t.get('answer') and not _is_empty_answer(t['answer'])
            and t.get('answer') != 'Skipped by candidate'
        ]
        skipped  = len(history) - len(answered)

        if len(answered) == 0:
            return jsonify({
                'overallScore': 0,
                'summary': f'The candidate skipped or did not answer any of the {len(history)} questions.',
                'strengths': [],
                'weaknesses': ['No questions were answered'],
                'recommendation': 'No Hire',
                'questionsAnswered': 0,
                'questionsSkipped': skipped,
                'relevanceScore': {
                    'total': 0,
                    'breakdown': {'interviewPerformance': 0, 'jdMatch': 0, 'skillGap': 0},
                    'recommendation': {
                        'category': 'REJECT',
                        'confidence': 'High',
                        'score': 0,
                        'reasoning': 'The candidate did not answer any questions.'
                    }
                }
            }), 200

        # Build context from ANSWERED questions only — skip entries don't contribute
        context = '\n\n'.join([
            f"Q: {t['question']}\nA: {t['answer']}\nScore: {t.get('evaluation', {}).get('score', 0)}"
            for t in answered
        ])

        skip_note = f"\nNote: {skipped} question(s) were skipped by the candidate." if skipped > 0 else ""

        prompt = f"""Generate a final recruitment report based on this interview.
{skip_note}
Only score based on the questions that were actually answered.
Do NOT give credit for questions that were skipped.

Interview history:
{context}

Respond with JSON:
{{
  "overallScore": <number 0-100>,
  "summary": "...",
  "strengths": ["..."],
  "weaknesses": ["..."],
  "recommendation": "Strong Hire" | "Hire" | "No Hire"
}}"""

        # Run main report generation and JD-match scoring in PARALLEL.
        # Previously these were sequential (main → jd_match → reasoning = ~15-25s).
        # Running them concurrently cuts that to ~8-12s.
        from concurrent.futures import as_completed as _asc
        with ThreadPoolExecutor(max_workers=2) as _tpe:
            _f_report   = _tpe.submit(call_azure_openai, prompt, True, 0.3, 500)
            _f_jd_match = _tpe.submit(analyze_jd_match, history, jd)

        result         = _f_report.result()
        _jd_match_val  = _f_jd_match.result()

        result['questionsAnswered'] = len(answered)
        result['questionsSkipped']  = skipped

        # Calculate relevance score using the already-computed jd_match value
        # so we don't call analyze_jd_match again inside calculate_relevance_score.
        relevance_score = calculate_relevance_score(history, jd, result, precomputed_jd_match=_jd_match_val)
        result['relevanceScore'] = relevance_score
        
        # Save to Azure Blob Storage (report container)
        try:
            if blob_service_client:
                session_id = f"session_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{secrets.token_hex(4)}"
                blob_data = {
                    'session_id':     session_id,
                    'candidate_name': data.get('candidate_name', 'Anonymous'),
                    'jd_title':       data.get('jd_title', 'N/A'),
                    'hr_name':        hr_name,
                    'years':          data.get('years', ''),
                    'question_type':  data.get('question_type', ''),
                    'timestamp':      datetime.now().isoformat(),
                    'history':        history,
                    'report':         result,
                    'status':         'Completed'
                }
                blob_client = blob_service_client.get_blob_client(container=report_container, blob=f"{session_id}.json")
                blob_client.upload_blob(json.dumps(blob_data), overwrite=True)
                _cache_invalidate(_candidates_cache)
        except Exception as storage_error:
            print(f"Storage error: {storage_error}")
        
        return jsonify(result)
    except Exception as e:
        return jsonify({'error': str(e)}), 500

def calculate_relevance_score(history, jd, report, precomputed_jd_match=None):
    """
    Calculate Final Candidate Relevance Score (0-100)
    Formula: (Interview Performance * 0.5) + (JD Match * 0.3) + (Skill Gap Penalty * 0.2)
    """
    # FIX 3: Only average over actually-answered questions.
    # Including skipped questions (score=0) in a small denominator inflates
    # the penalty unfairly, but worse — skipped questions that slipped through
    # with a non-zero score inflate the average unfairly the other way.
    real_answers = [
        t for t in history
        if t.get('answer') and not _is_empty_answer(t['answer'])
        and t.get('answer') != 'Skipped by candidate'
        and not t.get('evaluation', {}).get('skipped', False)
    ]
    if not real_answers:
        interview_score = 0
    else:
        avg_score = sum(t.get('evaluation', {}).get('score', 0) for t in real_answers) / len(real_answers)
        interview_score = (avg_score / 10) * 100
    
    # Use precomputed value when available (avoids a second OpenAI call)
    jd_match_score = precomputed_jd_match if precomputed_jd_match is not None else analyze_jd_match(history, jd)
    
    # Skill Gap Penalty (0-100) - based on weaknesses
    skill_gap_penalty = calculate_skill_gap(report.get('weaknesses', []))
    
    # Weighted calculation
    final_score = (interview_score * 0.5) + (jd_match_score * 0.3) + (skill_gap_penalty * 0.2)
    
    # Generate hiring recommendation
    recommendation = generate_hiring_recommendation(final_score, report)
    
    return {
        'total': round(final_score, 2),
        'breakdown': {
            'interviewPerformance': round(interview_score, 2),
            'jdMatch': round(jd_match_score, 2),
            'skillGap': round(skill_gap_penalty, 2)
        },
        'weights': {
            'interviewPerformance': 0.5,
            'jdMatch': 0.3,
            'skillGap': 0.2
        },
        'recommendation': recommendation
    }

def analyze_jd_match(history, jd):
    """Analyze how well candidate responses match JD requirements"""
    try:
        answers = ' '.join([t.get('answer', '') for t in history])
        prompt = f"""Job Description: {jd}

Candidate Answers: {answers}

Analyze how well the candidate's responses align with the job requirements. Rate the match from 0-100.

Respond with JSON:
{{"matchScore": <number 0-100>}}"""
        
        result = call_azure_openai(prompt, max_tokens=80, temperature=0.1)
        return result.get('matchScore', 70)
    except Exception as e:
        logger.warning(f"analyze_jd_match failed: {e}")
        return 0  # FIX 4: was 70 — unknown match should not be assumed passing

def calculate_skill_gap(weaknesses):
    """Calculate skill gap penalty (higher is better, fewer gaps)"""
    if not weaknesses:
        return 100
    
    # Penalty based on number of weaknesses (max 5 expected)
    penalty_per_weakness = 15
    total_penalty = min(len(weaknesses) * penalty_per_weakness, 60)
    
    return max(100 - total_penalty, 40)

def generate_hiring_recommendation(score, report):
    """
    Generate hiring recommendation based on relevance score and AI insights
    Categories: HIRE, CONSIDER, REJECT
    """
    # Rule-based classification — always read live config
    _ht = get_hiring_thresholds()
    hire_threshold     = _ht.get('HIRE',    80)
    consider_threshold = _ht.get('CONSIDER', 60)
    
    if score >= hire_threshold:
        category = 'HIRE'
        confidence = 'High'
    elif score >= consider_threshold:
        category = 'CONSIDER'
        confidence = 'Medium'
    else:
        category = 'REJECT'
        confidence = 'High'
    
    # AI-assisted reasoning
    reasoning = generate_ai_reasoning(score, category, report)
    
    return {
        'category': category,
        'confidence': confidence,
        'score': score,
        'reasoning': reasoning,
        'thresholds': get_hiring_thresholds()
    }

def generate_ai_reasoning(score, category, report):
    """Generate AI-assisted reasoning for the recommendation"""
    try:
        prompt = f"""Based on this candidate evaluation:
- Relevance Score: {score}/100
- Category: {category}
- Strengths: {', '.join(report.get('strengths', []))}
- Weaknesses: {', '.join(report.get('weaknesses', []))}
- Summary: {report.get('summary', '')}

Provide a brief 2-3 sentence justification for the {category} recommendation.

Respond with JSON:
{{"reasoning": "..."}}"""
        
        result = call_azure_openai(prompt, max_tokens=150, temperature=0.3)
        return result.get('reasoning', f'Score of {score} falls in {category} category.')
    except:
        return f'Score of {score} falls in {category} category based on defined thresholds.'

@app.route('/api/scoring-config', methods=['GET'])
def get_full_scoring_config():
    """Return the complete scoring config (thresholds + framework) in one call."""
    return jsonify(_scoring_config)


@app.route('/api/hiring-thresholds', methods=['GET', 'POST'])
def manage_thresholds():
    """Get or update hiring thresholds — admin only for writes."""
    if request.method == 'POST':
        if not session.get('user') or session.get('role') != 'admin':
            return jsonify({'error': 'Unauthorized'}), 401

    if request.method == 'GET':
        resp = jsonify(get_hiring_thresholds())
        resp.headers['Cache-Control'] = 'private, max-age=30'
        return resp

    data = request.json or {}

    # Validate
    hire     = data.get('HIRE')
    consider = data.get('CONSIDER')
    if hire is None or consider is None:
        return jsonify({'error': 'HIRE and CONSIDER thresholds are required'}), 400

    hire, consider = float(hire), float(consider)
    if not (0 <= consider < hire <= 100):
        return jsonify({'error': 'HIRE must be > CONSIDER, both between 0 and 100'}), 400

    # Update live config
    _scoring_config['hiring_thresholds'] = {
        'HIRE':    hire,
        'CONSIDER': consider,
        'REJECT':  0
    }

    # Persist to storage
    saved = _save_scoring_config_to_storage(_scoring_config)
    return jsonify({
        'success':   True,
        'persisted': saved,
        'thresholds': get_hiring_thresholds()
    })


@app.route('/api/scoring-framework', methods=['GET', 'POST'])
def manage_scoring_framework():
    """Get or update scoring parameter weights — admin only for writes."""
    if request.method == 'POST':
        if not session.get('user') or session.get('role') != 'admin':
            return jsonify({'error': 'Unauthorized'}), 401

    if request.method == 'GET':
        return jsonify(get_scoring_framework())

    data    = request.json or {}
    weights = data.get('weights', {})
    descriptions = data.get('descriptions', {})

    framework = get_scoring_framework()
    params    = framework['parameters']

    # Validate all submitted params exist
    unknown = [k for k in weights if k not in params]
    if unknown:
        return jsonify({'error': f'Unknown parameters: {unknown}'}), 400

    # Apply weights
    for param, weight in weights.items():
        params[param]['weight'] = round(float(weight), 4)

    # Apply optional description updates
    for param, desc in descriptions.items():
        if param in params and desc.strip():
            params[param]['description'] = desc.strip()

    # Validate weights sum to 1.0
    total = round(sum(p['weight'] for p in params.values()), 4)
    if abs(total - 1.0) > 0.01:
        return jsonify({'error': f'Weights must sum to 1.0 — current sum: {total}'}), 400

    # Update live config
    _scoring_config['scoring_framework'] = framework

    # Persist to storage
    saved = _save_scoring_config_to_storage(_scoring_config)
    return jsonify({
        'success':   True,
        'persisted': saved,
        'framework': get_scoring_framework()
    })


@app.route('/api/scoring-config/reset', methods=['POST'])
def reset_scoring_config():
    """Reset scoring config to defaults — admin only."""
    if not session.get('user') or session.get('role') != 'admin':
        return jsonify({'error': 'Unauthorized'}), 401

    import copy
    global _scoring_config
    # BUG FIX: dict() only shallow-copies. Nested dicts (scoring_framework.parameters)
    # were shared references, so saving weights after a reset would corrupt
    # _DEFAULT_SCORING_CONFIG, making every subsequent reset return wrong values.
    _scoring_config = copy.deepcopy(_DEFAULT_SCORING_CONFIG)
    saved = _save_scoring_config_to_storage(_scoring_config)
    return jsonify({'success': True, 'persisted': saved, 'config': _scoring_config})

@app.route('/api/detect-intent', methods=['POST'])
def detect_intent():
    if not session.get('user'):
        return jsonify({'error': 'Unauthorized'}), 401
    import re
    data       = request.json or {}
    transcript = data.get('transcript', '').lower().strip().rstrip('.?!')

    def matches(patterns):
        return any(re.search(p, transcript) for p in patterns)

    # END INTERVIEW — requires the word "interview" to prevent accidental triggers
    end_patterns = [
        r'\bend\s+(the\s+)?interview\b',
        r'\bstop\s+(the\s+)?interview\b',
        r'\bfinish\s+(the\s+)?interview\b',
        r"\b(i\s+want\s+to|i'?d\s+like\s+to|let'?s)\s+(end|stop|finish)\s+(the\s+)?interview\b",
    ]

    # CHANGE QUESTION
    change_patterns = [
        r'\b(another|different)\s+question\b',
        r'\bchange\s+(the\s+)?question\b',
        r'\bnew\s+question\b',
        r'\bi\s+want\s+a\s+different\s+question\b',
        r'\bcan\s+we\s+change\b',
    ]

    # REPEAT — must be a clear polite request, not a bare word mid-answer
    repeat_patterns = [
        r'^can\s+(you|u)\s+(please\s+)?(repeat|say\s+it\s+again|read\s+it\s+again)',
        r'^could\s+you\s+(please\s+)?(repeat|say\s+(it|that)\s+again)',
        r'^please\s+(repeat|say\s+it\s+again)',
        r'^(repeat|say)\s+(the|this)\s+question(\s+again)?$',
        r'^say\s+(it|that|the\s+question)\s+again$',
        r'^(pardon|come\s+again|what\s+was\s+the\s+question)$',
        r'^i\s+(missed|didn\'?t\s+catch|didn\'?t\s+hear)\s+(that|the\s+question)',
        r'^(sorry\s+)?(can|could)\s+you\s+repeat\s+(that|the\s+question)',
        r"^i\s+didn\'?t\s+get\s+that$",
    ]

    # REPHRASE — bare "rephrase" inside a real answer won't match
    rephrase_patterns = [
        r'^can\s+(you|u)\s+(please\s+)?rephrase(\s+(the|this)\s+question(s)?)?$',
        r'^could\s+you\s+(please\s+)?rephrase(\s+(the|this)\s+question(s)?)?$',
        r'^please\s+rephrase(\s+(the|this)\s+question(s)?)?$',
        r'^rephrase\s+(the|this)\s+question$',
        r'^(can|could)\s+(you|u)\s+(say|put|word)\s+it\s+(differently|another\s+way)$',
        r'^(can|could)\s+(you|u)\s+reword\s+(the|this)\s+question$',
    ]

    # SIMPLIFY — "simpler" or "easier" inside an answer won't fire
    simplify_patterns = [
        r'^can\s+(you|u)\s+(please\s+)?simplify(\s+(the|this)\s+question(s)?)?$',
        r'^could\s+you\s+(please\s+)?simplify(\s+(the|this)\s+question(s)?)?$',
        r'^please\s+simplify(\s+(the|this)\s+question(s)?)?$',
        r'^simplify\s+(the|this)\s+question$',
        r'^(can|could)\s+(you|u)\s+make\s+it\s+(simpler|easier)$',
        r'^(can|could)\s+(you|u)\s+explain\s+it\s+in\s+simpler\s+terms$',
        r"^i\s+(don\'?t|can\'?t)\s+understand\s+(the|this)\s+question$",
        r'^(the\s+question|this|that)\s+(question\s+)?is\s+too\s+(complex|complicated|difficult|hard|technical)$',
    ]

    # SKIP — bare "skip"/"pass" removed; "i don't know" kept as it's a complete phrase
    skip_patterns = [
        r'^(can|could)\s+(you|i|we|u)\s+(please\s+)?skip(\s+(this|the)\s+question(s)?)?$',
        r"^(let\'?s|i\s+want\s+to|i\'?d\s+like\s+to)\s+skip(\s+(this|the)\s+question)?$",
        r'^skip\s+(this|the)\s+question$',
        r"^i\s+don\'?t\s+know(\s+(this|the\s+answer|how\s+to\s+answer(\s+this)?))?$",
        r'^i\s+have\s+no\s+idea$',
        r'^(can|could)\s+(i|we)\s+(pass|move\s+on)(\s+from\s+this)?$',
        r'^next\s+question$',
        r'^move\s+on$',
        r"^i\s+can\'?t\s+answer\s+(this|this\s+question)?$",
    ]

    # CLARIFICATION
    clarification_patterns = [
        r'\bdo\s+you\s+mean\b',
        r'\bcan\s+you\s+clarify\b',
        r'\bcould\s+you\s+clarify\b',
        r'\bwhat\s+do\s+you\s+mean\b',
        r'\bare\s+you\s+asking\b',
        r'\bdo\s+you\s+want\s+me\s+to\b',
    ]

    # CONTINUE (resume after pause)
    continue_patterns = [
        r'^(can\s+(you|u)\s+(please\s+)?continue)$',
        r'^(please\s+)?continue$',
        r'^(go\s+on|go\s+ahead)$',
        r'^(resume|let\'?s\s+continue|let\'?s\s+go)$',
        r'^(yes\s+please|yes\s+continue|yes\s+go\s+ahead)$',
        r'^(i\'?m\s+ready|ready)$',
    ]

    if matches(end_patterns):
        return jsonify({'intent': 'END_INTERVIEW'})
    if matches(change_patterns):
        return jsonify({'intent': 'CHANGE_QUESTION_REQUEST'})
    if matches(continue_patterns):
        return jsonify({'intent': 'CONTINUE_REQUEST'})
    if matches(rephrase_patterns):
        return jsonify({'intent': 'REPHRASE_REQUEST'})
    if matches(simplify_patterns):
        return jsonify({'intent': 'SIMPLIFY_REQUEST'})
    if matches(repeat_patterns):
        return jsonify({'intent': 'REPEAT_REQUEST'})
    if matches(skip_patterns):
        return jsonify({'intent': 'SKIP_REQUEST'})
    if matches(clarification_patterns) and len(transcript) < 100:
        return jsonify({'intent': 'CLARIFICATION'})

    return jsonify({'intent': 'ANSWER'})

@app.route('/api/rephrase-question', methods=['POST'])
def rephrase_question():
    if not session.get('user'):
        return jsonify({'error': 'Unauthorized'}), 401
    data = request.json or {}
    if not data.get('question'):
        return jsonify({'error': 'Missing question parameter'}), 400
    
    try:
        prompt = f"""Rephrase this interview question in different words while keeping the same meaning and difficulty:
"{data.get('question')}"

Provide only the rephrased question as plain text, no JSON, no quotes."""
        
        result = call_azure_openai(prompt, use_json=False)
        return jsonify({'question': result})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/api/simplify-question', methods=['POST'])
def simplify_question():
    if not session.get('user'):
        return jsonify({'error': 'Unauthorized'}), 401
    data = request.json or {}
    if not data.get('question'):
        return jsonify({'error': 'Missing question parameter'}), 400
    
    try:
        prompt = f"""Explain this interview question in simpler, easier terms. Remove technical jargon and make it conversational:
"{data.get('question')}"

Provide only the simplified explanation as plain text, no JSON, no quotes."""
        
        result = call_azure_openai(prompt, use_json=False)
        return jsonify({'question': result})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/api/clarification-answer', methods=['POST'])
def clarification_answer():
    if not session.get('user'):
        return jsonify({'error': 'Unauthorized'}), 401
    try:
        data = request.json or {}
        question = data.get('question')
        clarification = data.get('clarification')
        
        if not question or not clarification:
            return jsonify({'error': 'Missing required parameters'}), 400
        
        prompt = f"""You are a neutral corporate interviewer. The candidate is asking for clarification about a question.

Original Question: "{question}"
Candidate's Clarification: "{clarification}"

Provide a brief, neutral answer (1-2 sentences max) that clarifies the question scope.
Keep corporate tone. No jargon.

Respond with valid JSON:
{{"answer": "..."}}"""
        
        result = call_azure_openai(prompt)
        return jsonify(result)
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/api/alternative-question', methods=['POST'])
def alternative_question():
    if not session.get('user'):
        return jsonify({'error': 'Unauthorized'}), 401
    try:
        data = request.json or {}
        jd = data.get('jd')
        original = data.get('original')
        difficulty = data.get('difficulty')
        topic = data.get('topic')
        cluster = data.get('cluster')
        question_type = data.get('questionType')
        category = data.get('category', 'theoretical')
        
        prompt = f"""Generate an ALTERNATIVE interview question with these exact constraints:
- DIFFERENT from: "{original}"
- SAME difficulty level: {difficulty}
- SAME topic cluster: {cluster}
- SAME general topic area: {topic}
- Question type: {question_type}
- Category: {category}
- Based on JD: "{jd}"

Respond with valid JSON:
{{
  "question": "...",
  "difficulty": "{difficulty}",
  "topic": "{topic}",
  "topicCluster": "{cluster}",
  "category": "{category}"
}}"""
        
        result = call_azure_openai(prompt)
        result['id'] = data.get('id')
        result['tier'] = data.get('tier')
        result['category'] = category
        return jsonify(result)
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/api/speech-token', methods=['POST'])
def get_speech_token():
    try:
        token_url = f"https://{AZURE_SPEECH_REGION}.api.cognitive.microsoft.com/sts/v1.0/issueToken"
        headers = {'Ocp-Apim-Subscription-Key': AZURE_SPEECH_KEY}
        response = _http_session.post(token_url, headers=headers, timeout=SPEECH_TIMEOUT)
        response.raise_for_status()
        return jsonify({
            'token': response.text,
            'region': AZURE_SPEECH_REGION
        })
    except requests.Timeout:
        logger.error(f"Speech token timeout after {SPEECH_TIMEOUT}s")
        return jsonify({'error': 'Speech token request timeout'}), 408
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/api/interview-history', methods=['GET'])
def get_interview_history():
    try:
        if not session.get('user'):
            return jsonify({'error': 'Unauthorized'}), 401

        if not blob_service_client:
            return jsonify({'error': 'Storage not configured', 'history': []}), 200
        container_client = blob_service_client.get_container_client(report_container)
        blobs = container_client.list_blobs()
        history_list = []
        
        for blob in blobs:
            blob_client = blob_service_client.get_blob_client(container=report_container, blob=blob.name)
            blob_data = json.loads(blob_client.download_blob().readall())
            history_list.append({
                'session_id': blob_data.get('session_id'),
                'timestamp': blob_data.get('timestamp'),
                'report': blob_data.get('report')
            })
        
        history_list.sort(key=lambda x: x.get('timestamp') or '', reverse=True)  # FIX: safe None fallback
        return jsonify({'history': history_list[:20]})
    except Exception as e:
        return jsonify({'error': str(e), 'history': []}), 200

# JD Management APIs
@app.route('/api/hr/register', methods=['POST'])
def hr_register_api():
    try:
        if not user_model:
            return jsonify({'success': False, 'error': 'User service not configured'}), 500
        data = request.json or {}
        username = data.get('username', '').strip()
        password = data.get('password', '')
        email = data.get('email', '').strip()
        
        if not username or not password or not email:
            return jsonify({'success': False, 'error': 'All fields are required'}), 400
        
        if user_model.exists(username):
            return jsonify({'success': False, 'error': 'Username already exists'}), 400
        
        user_model.create(username, password, email, role='hr')
        return jsonify({'success': True, 'message': 'HR account created successfully'})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500

@app.route('/api/admin/hr-users', methods=['GET'])
def get_hr_users():
    try:
        if not session.get('user') or session.get('role') != 'admin':
            return jsonify({'success': False, 'error': 'Unauthorized'}), 401
        
        if not user_model:
            return jsonify({'success': False, 'error': 'User service not configured'}), 500
        
        with ThreadPoolExecutor(max_workers=2) as _pool:
            _fu = _pool.submit(user_model.get_all_hr)
            _fa = _pool.submit(get_login_activity)
            users    = _fu.result()
            activity = _fa.result()
        
        stats = {
            'total': len(users),
            'active': len([u for u in users if u.get('status') == 'approved']),
            'pending': len([u for u in users if u.get('status') == 'pending']),
            'denied': len([u for u in users if u.get('status') == 'denied'])
        }
        
        return jsonify({
            'success': True,
            'users': users,
            'stats': stats,
            'activity': activity
        })
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500

@app.route('/api/admin/hr-access', methods=['POST'])
def manage_hr_access():
    try:
        if not session.get('user') or session.get('role') != 'admin':
            return jsonify({'success': False, 'error': 'Unauthorized'}), 401
        
        if not user_model:
            return jsonify({'success': False, 'error': 'User service not configured'}), 500
        
        data = request.json or {}
        username = data.get('username')
        action = data.get('action')

        # BUG FIX: missing validation — None username was passed straight into
        # Azure Table Storage calls, causing an unhandled exception.
        if not username or not action:
            return jsonify({'success': False, 'error': 'Missing username or action'}), 400

        if action == 'approve':
            user_model.update_status(username, 'approved')
        elif action == 'deny':
            user_model.update_status(username, 'denied')
        elif action == 'delete':
            user_model.delete(username)
        
        return jsonify({'success': True})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500

def get_login_activity():
    try:
        if not blob_service_client:
            return []
        container_client = blob_service_client.get_container_client('interview-history')
        blobs = list(container_client.list_blobs(name_starts_with='activity/'))
        blobs = sorted(blobs, key=lambda x: x.last_modified, reverse=True)[:10]
        activity = []
        for blob in blobs:
            try:
                blob_client = blob_service_client.get_blob_client(container='interview-history', blob=blob.name)
                data = json.loads(blob_client.download_blob().readall())
                activity.append(data)
            except:
                continue
        return activity
    except:
        return []
@app.route('/api/admin/login', methods=['POST'])
def admin_login():
    data = request.json or {}
    username = data.get('username')
    password = data.get('password')
    
    # Check admin — secure hash comparison, never plaintext
    if username == ADMIN_USERNAME and _cph(_ADMIN_PASSWORD_HASH, password):
        session['user'] = username
        session['role'] = 'admin'
        return jsonify({'success': True, 'role': 'admin', 'redirect': '/admin'})

    # Check HR users from env var — compare via check_password_hash
    if username in HR_USERS and _cph(HR_USERS[username], password):
        session['user'] = username
        session['role'] = 'hr'
        log_activity(username, 'login')
        return jsonify({'success': True, 'role': 'hr', 'redirect': '/hr/dashboard'})
    
    # Check registered users
    if not user_model:
        return jsonify({'success': False, 'error': 'Invalid username or password'}), 401
    
    user = user_model.get_by_username(username)
    if user:
        if user_model.verify_password(user, password):  # FIX: secure hash comparison, not plaintext
            if user.get('status') == 'pending':
                return jsonify({'success': False, 'error': 'Account created successfully! Please wait for admin approval to access the system.'}), 403
            elif user.get('status') == 'denied':
                return jsonify({'success': False, 'error': 'Access denied by admin. Please contact the administrator for more information.'}), 403
            
            session['user'] = username
            session['role'] = user.get('role', 'user')
            user_model.update_login(username)
            log_activity(username, 'login')
            redirect_url = '/hr/dashboard' if user.get('role') == 'hr' else '/'
            return jsonify({'success': True, 'role': user.get('role', 'user'), 'redirect': redirect_url})
        else:
            return jsonify({'success': False, 'error': 'Invalid username or password'}), 401
    
    return jsonify({'success': False, 'error': 'Invalid username or password'}), 401

def log_activity(username, action):
    try:
        if not blob_service_client:
            return
        # Ensure the container exists — it won't on a fresh deployment
        try:
            blob_service_client.create_container('interview-history')
        except Exception:
            pass  # Already exists
        activity_id = f"activity_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{secrets.token_hex(4)}"
        activity_data = {
            'username': username,
            'action': action,
            'timestamp': datetime.now().isoformat()
        }
        blob_client = blob_service_client.get_blob_client(container='interview-history', blob=f"activity/{activity_id}.json")
        blob_client.upload_blob(json.dumps(activity_data), overwrite=True)
    except:
        pass

@app.route('/api/admin/jd', methods=['GET', 'POST'])
def manage_jds():
    try:
        if not session.get('user') or session.get('role') != 'admin':
            return jsonify({'error': 'Unauthorized'}), 401

        if not jd_model:
            return jsonify({'error': 'JD service not configured'}), 500
        
        if request.method == 'GET':
            with _jd_cache_lock:
                cached_jds = _cache_get(_jd_cache)
                if cached_jds is not None:
                    return jsonify({'jds': cached_jds})
                jds = jd_model.get_all()
                _cache_set(_jd_cache, jds)
            return jsonify({'jds': jds})
        
        if request.method == 'POST':
            data = request.json or {}
            # BUG FIX: cache invalidation was not inside the lock, creating a
            # race condition where a concurrent GET could re-populate the cache
            # between the invalidate and the create calls.
            with _jd_cache_lock:
                _cache_invalidate(_jd_cache)
            jd = jd_model.create(
                title=data['title'],
                description=data['description'],
                requirements=data['requirements'],
                experience_level=data['experience_level'],
                department=data['department']
            )
            return jsonify({'success': True, 'jd': jd})
        
        return jsonify({'error': 'Method not allowed'}), 405
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/api/admin/jd/<jd_id>', methods=['GET', 'PUT', 'DELETE'])
def manage_jd(jd_id):
    try:
        if not session.get('user') or session.get('role') != 'admin':
            return jsonify({'error': 'Unauthorized'}), 401

        if not jd_model:
            return jsonify({'error': 'JD service not configured'}), 500
        
        if request.method == 'GET':
            jd = jd_model.get_by_id(jd_id)
            return jsonify({'jd': jd})
        
        if request.method == 'PUT':
            data = request.json or {}
            jd = jd_model.update(
                jd_id=jd_id,
                title=data['title'],
                description=data['description'],
                requirements=data['requirements'],
                experience_level=data['experience_level'],
                department=data['department']
            )
            # BUG FIX: cache was not cleared on edit, so the JD list showed
            # stale data for up to 30 seconds after saving changes.
            with _jd_cache_lock:
                _cache_invalidate(_jd_cache)
            return jsonify({'success': True, 'jd': jd})
        
        if request.method == 'DELETE':
            jd_model.delete(jd_id)
            _cache_invalidate(_jd_cache)
            return jsonify({'success': True})
        
        return jsonify({'error': 'Method not allowed'}), 405
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/api/admin/candidates', methods=['GET'])
def get_candidates():
    try:
        if not session.get('user'):
            return jsonify({'error': 'Unauthorized'}), 401
        
        if not blob_service_client:
            return jsonify({'candidates': []})
        
        role = session.get('role')
        username = session.get('user')
        
        # Serve from cache when fresh
        with _candidates_cache_lock:
            cached = _cache_get(_candidates_cache)
            if cached is not None:
                logger.info("Serving candidates from cache")
                all_candidates = cached
            else:
                container_client = blob_service_client.get_container_client(report_container)
                blob_list = list(container_client.list_blobs())

                def _fetch_blob(blob_name):
                    try:
                        bc = blob_service_client.get_blob_client(container=report_container, blob=blob_name)
                        d  = json.loads(bc.download_blob().readall())
                        return {
                            'session_id':     d.get('session_id'),
                            'candidate_name': d.get('candidate_name', 'Anonymous'),
                            'jd_title':       d.get('jd_title', 'N/A'),
                            'hr_name':        d.get('hr_name', 'Unknown'),
                            'timestamp':      d.get('timestamp'),
                            'final_score':    d.get('report', {}).get('relevanceScore', {}).get('total', 0),
                            'recommendation': d.get('report', {}).get('relevanceScore', {}).get('recommendation', {}).get('category', 'N/A'),
                            'status':         d.get('status', 'Completed')
                        }
                    except Exception as ex:
                        logger.warning(f"Skipping blob {blob_name}: {ex}")
                        return None

                futs = {executor.submit(_fetch_blob, b.name): b.name for b in blob_list}
                all_candidates = [f.result() for f in as_completed(futs) if f.result()]
                # Sort before caching so every consumer gets pre-sorted data
                all_candidates.sort(key=lambda x: x.get('timestamp') or '', reverse=True)
                _cache_set(_candidates_cache, all_candidates)
                logger.info(f"Loaded {len(all_candidates)} candidates from Azure (parallel)")

        if role == 'hr':
            all_candidates = [c for c in all_candidates if c.get('hr_name') == username]

        return jsonify({'candidates': all_candidates})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/api/interview-report/<session_id>', methods=['GET'])
def get_interview_report(session_id):
    try:
        if not session.get('user'):
            return jsonify({'error': 'Unauthorized'}), 401
        
        if not blob_service_client:
            return jsonify({'error': 'Storage not configured'}), 500
        
        blob_client = blob_service_client.get_blob_client(container=report_container, blob=f"{session_id}.json")
        data = json.loads(blob_client.download_blob().readall())
        
        # HR users can only view their own interviews
        role = session.get('role')
        username = session.get('user')
        if role == 'hr' and data.get('hr_name') != username:
            return jsonify({'error': 'Unauthorized'}), 403
        
        return jsonify({'report': data})
    except Exception as e:
        return jsonify({'error': str(e)}), 404

@app.route('/api/interview-progress', methods=['POST'])
def get_interview_progress():
    """Calculate and return interview progress metrics with timing"""
    if not session.get('user'):
        return jsonify({'error': 'Unauthorized'}), 401
    try:
        data = request.json or {}
        history = data.get('history', [])
        total_questions = data.get('total_questions', 8)
        current_question_duration = data.get('current_question_duration', 0)
        
        answered = len(history)
        progress_percent = round((answered / total_questions) * 100) if total_questions > 0 else 0
        
        # Calculate total time spent
        total_time = sum([q.get('duration', 0) for q in history]) + current_question_duration
        
        # Check if approaching time limit
        time_limit_warning = current_question_duration > (ANSWER_TIME_LIMIT * 0.8)
        
        return jsonify({
            'answered': answered,
            'total': total_questions,
            'remaining': total_questions - answered,
            'progress_percent': progress_percent,
            'total_time': total_time,
            'current_question_duration': current_question_duration,
            'answer_time_limit': ANSWER_TIME_LIMIT,
            'time_limit_warning': time_limit_warning
        })
    except Exception as e:
        logger.error(f"Progress calculation error: {str(e)}")
        return jsonify({'error': str(e)}), 500

@app.route('/api/execute-code', methods=['POST'])
def execute_code():
    """Execute code in specified language and return output"""
    if not session.get('user'):
        return jsonify({'error': 'Unauthorized'}), 401
    try:
        data = request.json or {}
        code = data.get('code', '')
        language = data.get('language', 'python')
        
        if not code:
            return jsonify({'error': 'No code provided'}), 400
        
        # Use Piston API for code execution (free, supports multiple languages)
        piston_url = 'https://emkc.org/api/v2/piston/execute'
        
        # Language version mapping
        lang_versions = {
            'python': '3.10.0',
            'java': '15.0.2',
            'cpp': '10.2.0',
            'c': '10.2.0',
            'javascript': '18.15.0',
            'typescript': '5.0.3',
            'go': '1.16.2',
            'rust': '1.68.2',
            'ruby': '3.0.1',
            'php': '8.2.3'
        }
        
        payload = {
            'language': language,
            'version': lang_versions.get(language, '*'),
            'files': [{
                'content': code
            }]
        }
        
        response = requests.post(piston_url, json=payload, timeout=10)
        result = response.json()
        
        if 'run' in result:
            output = result['run'].get('output', '')
            stderr = result['run'].get('stderr', '')
            return jsonify({
                'success': True,
                'output': output if output else stderr,
                'error': stderr if stderr and not output else None
            })
        else:
            return jsonify({'success': False, 'error': 'Execution failed'}), 500
            
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500

# WebSocket handlers for real-time voice streaming
@socketio.on('connect')
def handle_connect():
    from flask import request as flask_req
    sid = getattr(flask_req, 'sid', None)
    if ws_voice_handler and sid:
        result = ws_voice_handler.handle_connect(sid)
        emit('connected', result)
    else:
        emit('connected', {'status': 'success', 'message': 'WebSocket connected'})

@socketio.on('disconnect')
def handle_disconnect():
    from flask import request as flask_req
    sid = getattr(flask_req, 'sid', None)
    if ws_voice_handler and sid:
        ws_voice_handler.handle_disconnect(sid)

@socketio.on('audio_chunk')
def handle_audio_chunk(data):
    """Handle streaming audio chunks from client"""
    from flask import request as flask_req
    sid = getattr(flask_req, 'sid', None)
    if ws_voice_handler and sid:
        result = ws_voice_handler.handle_audio_chunk(sid, data)
        if result['status'] == 'success':
            emit('chunk_received', result)
        else:
            emit('error', result)
    else:
        emit('error', {'type': 'handler_not_initialized', 'message': 'Voice handler not available'})

@socketio.on('start_recognition')
def handle_start_recognition():
    """Start speech recognition session"""
    from flask import request as flask_req
    sid = getattr(flask_req, 'sid', None)
    if ws_voice_handler and sid:
        result = ws_voice_handler.handle_start_recognition(sid)
        emit('recognition_started', result)
    else:
        emit('error', {'type': 'handler_not_initialized', 'message': 'Voice handler not available'})

@socketio.on('stop_recognition')
def handle_stop_recognition():
    """Stop speech recognition session"""
    from flask import request as flask_req
    sid = getattr(flask_req, 'sid', None)
    if ws_voice_handler and sid:
        result = ws_voice_handler.handle_stop_recognition(sid)
        emit('recognition_stopped', result)
    else:
        emit('error', {'type': 'handler_not_initialized', 'message': 'Voice handler not available'})

# Enhanced error handling for speech token
@app.route('/api/speech-token-retry', methods=['POST'])
def get_speech_token_with_retry():
    """Get speech token with retry logic"""
    max_retries = 3
    retry_delay = 1
    
    for attempt in range(max_retries):
        try:
            token_url = f"https://{AZURE_SPEECH_REGION}.api.cognitive.microsoft.com/sts/v1.0/issueToken"
            headers = {'Ocp-Apim-Subscription-Key': AZURE_SPEECH_KEY}
            response = _http_session.post(token_url, headers=headers, timeout=10)
            response.raise_for_status()
            
            return jsonify({
                'success': True,
                'token': response.text,
                'region': AZURE_SPEECH_REGION,
                'attempt': attempt + 1
            })
        except requests.exceptions.Timeout:
            logger.warning(f'Speech token timeout (attempt {attempt + 1}/{max_retries})')
            if attempt < max_retries - 1:
                time.sleep(retry_delay)
                continue
            return jsonify({'success': False, 'error': 'Request timeout', 'type': 'timeout'}), 408
        except requests.exceptions.RequestException as e:
            logger.error(f'Speech token error (attempt {attempt + 1}/{max_retries}): {str(e)}')
            if attempt < max_retries - 1:
                time.sleep(retry_delay)
                continue
            return jsonify({'success': False, 'error': str(e), 'type': 'network'}), 500
    
    return jsonify({'success': False, 'error': 'Max retries exceeded', 'type': 'max_retries'}), 500

# Performance monitoring endpoint
@app.route('/api/performance-metrics', methods=['POST'])
def log_performance_metrics():
    """Log performance metrics from client"""
    try:
        data = request.json or {}
        metrics = {
            'timestamp': datetime.now().isoformat(),
            'latency': data.get('latency'),
            'audio_duration': data.get('audio_duration'),
            'processing_time': data.get('processing_time'),
            'session_id': data.get('session_id')
        }
        logger.info(f'Performance metrics: {json.dumps(metrics)}')
        return jsonify({'success': True})
    except Exception as e:
        logger.error(f'Metrics logging error: {str(e)}')
        return jsonify({'success': False, 'error': str(e)}), 500

# ── Health check endpoint ────────────────────────────────────────────────────
@app.route('/health')
def health_check():
    """Azure App Service health probe endpoint."""
    return jsonify({
        'status': 'healthy',
        'timestamp': datetime.now().isoformat(),
        'storage': blob_service_client is not None,
        'search': search_client is not None
    }), 200


if __name__ == '__main__':
    # Local dev only — production uses gunicorn via startup.sh
    port = int(os.getenv('PORT', 5001))
    _debug = os.getenv('FLASK_DEBUG', 'False').lower() == 'true'
    socketio.run(app, host='0.0.0.0', port=port, debug=_debug)

// Global state
let appState = {
    status: 'IDLE',
    questions: [],
    history: [],
    report: null,
    error: null,
    currentIndex: 0,
    isListening: false,
    isSpeaking: false,
    isEvaluating: false,
    isPaused: false,
    transcript: '',
    interimTranscript: '',
    codeInput: '',
    isCodingQuestion: false,
    awaitingCodeExplanation: false,
    awaitingDoneConfirmation: false,
    jd: '',
    level: '',
    questionType: '',
    years: '',
    candidateName: '',
    jdTitle: '',
    hrName: '',
    recognizer: null,
    lastQuestion: '',
    rephraseCount: 0,
    clarificationCount: 0,
    nudgeIssued: false,
    questionChangeHistory: new Map(),
    speechToken: null,
    speechRegion: '',
    selectedLanguage: 'python',
    codeOutput: '',
    isExecuting: false,
    interviewStartTime: null,
    interviewEndTime: null,
    transcriptionEnabled: false,
    accumulatedTranscript: ''
};

// ── XSS sanitiser ─────────────────────────────────────────────────────────────
// Use esc() on every user-supplied value before inserting into innerHTML.
function esc(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// ── DEFAULT_STATE factory ──────────────────────────────────────────────────────
// Single source of truth for initial state — used by handleRestart() and
// handleBackToSetup() so both are always identical and no field is forgotten.
function makeDefaultState(preserveToken) {
    return {
        status: 'IDLE',
        questions: [],
        history: [],
        report: null,
        error: null,
        currentIndex: 0,
        isListening: false,
        isSpeaking: false,
        isEvaluating: false,
        isPaused: false,
        transcript: '',
        interimTranscript: '',
        accumulatedTranscript: '',
        codeInput: '',
        isCodingQuestion: false,
        awaitingCodeExplanation: false,
        awaitingDoneConfirmation: false,
        jd: '',
        level: '',
        questionType: '',
        years: '',
        candidateName: '',
        jdTitle: '',
        hrName: '',
        recognizer: null,
        lastQuestion: '',
        rephraseCount: 0,
        clarificationCount: 0,
        nudgeIssued: false,
        questionChangeHistory: new Map(),
        speechToken: preserveToken ? appState.speechToken : null,
        speechRegion: preserveToken ? appState.speechRegion : '',
        selectedLanguage: 'python',
        codeOutput: '',
        isExecuting: false,
        interviewStartTime: null,
        interviewEndTime: null,
        transcriptionEnabled: false,
    };
}


function saveState() {
    const stateToSave = {
        status: appState.status,
        questions: appState.questions,
        history: appState.history,
        report: appState.report,
        currentIndex: appState.currentIndex,
        jd: appState.jd,
        level: appState.level,
        questionType: appState.questionType,
        years: appState.years,
        candidateName: appState.candidateName,
        jdTitle: appState.jdTitle,
        hrName: appState.hrName,
        lastQuestion: appState.lastQuestion,
        rephraseCount: appState.rephraseCount,
        clarificationCount: appState.clarificationCount,
        questionChangeHistory: Array.from(appState.questionChangeHistory.entries()),
        interviewStartTime: appState.interviewStartTime,
        interviewEndTime: appState.interviewEndTime
    };
    localStorage.setItem('interviewState', JSON.stringify(stateToSave));
}

// Load state from localStorage
function loadState() {
    const saved = localStorage.getItem('interviewState');
    if (saved) {
        const parsed = JSON.parse(saved);
        appState.status = parsed.status;
        appState.questions = parsed.questions || [];
        appState.history = parsed.history || [];
        appState.report = parsed.report;
        appState.currentIndex = parsed.currentIndex || 0;
        appState.jd = parsed.jd || '';
        appState.level = parsed.level || '';
        appState.questionType = parsed.questionType || '';
        appState.years = parsed.years || '';
        appState.candidateName = parsed.candidateName || '';
        appState.jdTitle = parsed.jdTitle || '';
        appState.hrName = parsed.hrName || '';
        appState.lastQuestion = parsed.lastQuestion || '';
        appState.rephraseCount = parsed.rephraseCount || 0;
        appState.clarificationCount = parsed.clarificationCount || 0;
        appState.questionChangeHistory = new Map(parsed.questionChangeHistory || []);
        appState.interviewStartTime = parsed.interviewStartTime;
        appState.interviewEndTime = parsed.interviewEndTime;
        appState.awaitingDoneConfirmation = false;
    }
}

// Fetch Azure config with caching
let tokenCache = null;
let tokenExpiry = 0;
async function loadConfig() {
    if (tokenCache && Date.now() < tokenExpiry) {
        appState.speechToken = tokenCache.token;
        appState.speechRegion = tokenCache.region;
        return;
    }
    try {
        const response = await fetch('/api/speech-token', { method: 'POST' });
        const config = await response.json();
        tokenCache = config;
        tokenExpiry = Date.now() + 480000; // 8 minutes (tokens last 10 min)
        appState.speechToken = config.token;
        appState.speechRegion = config.region;
    } catch (error) {
        console.error('Failed to load speech token:', error);
    }
}

// Initialize app
document.addEventListener('DOMContentLoaded', async () => {
    // Fetch current user session
    try {
        const userResponse = await fetch('/api/current-user');
        if (userResponse.ok) {
            const userData = await userResponse.json();
            appState.hrName = userData.username || 'Unknown';
        }
    } catch (e) {
        console.log('No user session found');
    }
    
    // ── ISSUE 4 FIX: Retain state on refresh ─────────────────────────────────
    // Previously ALL state was wiped on every page load, so refreshing during
    // an interview lost all progress. Now we only clear state when explicitly
    // requested via ?reset=true, or when the interview is already finished.
    const urlParams = new URLSearchParams(window.location.search);
    const forceReset = urlParams.get('reset') === 'true';

    if (forceReset) {
        localStorage.removeItem('interviewState');
        window.history.replaceState({}, document.title, window.location.pathname);
    } else {
        // Restore state if a live session exists
        const saved = localStorage.getItem('interviewState');
        if (saved) {
            try {
                const parsed = JSON.parse(saved);
                // Only restore mid-interview states — not IDLE or COMPLETED
                const liveStates = ['INTERVIEWING', 'EVALUATING', 'GENERATING_QUESTIONS'];
                if (liveStates.includes(parsed.status)) {
                    loadState();
                    // Show a resume banner so the candidate knows what happened
                    appState._showResumeBanner = true;
                } else {
                    localStorage.removeItem('interviewState');
                }
            } catch (_) {
                localStorage.removeItem('interviewState');
            }
        }
    }

    renderApp();
    loadConfig();
});

function renderApp() {
    const mainContent = document.getElementById('mainContent');

    if (appState.error) {
        mainContent.innerHTML = `
            <div class="bg-white/90 backdrop-blur-md border-2 border-red-300 text-red-700 px-6 py-4 rounded-2xl flex items-center gap-3 mb-8 shadow-2xl">
                <i class="fas fa-exclamation-triangle text-red-500"></i>
                ${appState.error}
            </div>
        `;
    }

    // ISSUE 4 FIX: Show resume banner and re-speak current question after restore
    if (appState._showResumeBanner) {
        appState._showResumeBanner = false;
        setTimeout(() => {
            showResumeBanner();
        }, 400);
        // Re-speak the current question after restore so candidate is not left in silence.
        // 1200ms delay lets the UI render and AudioContext unlock first.
        setTimeout(async () => {
            if (appState.status === 'INTERVIEWING' && appState.questions.length > 0) {
                const q = appState.questions[appState.currentIndex];
                if (q && q.question) {
                    appState.isCodingQuestion = q.category === 'coding' || q.category === 'programming';
                    appState.lastQuestion     = q.question;
                    appState.isSpeaking       = true;
                    renderApp();
                    await speakText('Welcome back. Your session has been restored. Here is your current question. ' + q.question);
                    appState.isSpeaking = false;
                    renderApp();
                    if (!appState.isCodingQuestion) {
                        await startListening();
                    }
                }
            }
        }, 1200);
    }

    if (appState.status === 'IDLE') {
        renderJDInput();
    } else if (appState.status === 'INSTRUCTIONS') {
        renderInstructions();
    } else if (appState.status === 'GENERATING_QUESTIONS') {
        renderGeneratingQuestions();
    } else if (appState.status === 'INTERVIEWING') {
        renderInterviewRoom();
    } else if (appState.status === 'EVALUATING') {
        renderEvaluating();
    } else if (appState.status === 'COMPLETED') {
        renderReport();
    }
}

function renderJDInput() {
    const mainContent = document.getElementById('mainContent');
    mainContent.innerHTML = `
        <div class="bg-white/90 backdrop-blur-md p-8 rounded-3xl shadow-2xl border-2 border-white/50 max-w-2xl w-full">
            <div class="flex items-center gap-3 mb-6">
                <div class="bg-[#F7941D] p-3 rounded-2xl shadow-lg">
                    <i class="fas fa-file-alt text-white text-xl"></i>
                </div>
                <h2 class="text-2xl font-bold text-[#2D3E50]">Job Description Setup</h2>
            </div>
            
            <div class="mb-6">
                <button onclick="toggleHistory()" class="w-full px-4 py-2 bg-[#F4F6F9] hover:bg-[#E8ECF0] text-[#2D3E50] rounded-xl transition-all flex items-center justify-between">
                    <span class="flex items-center gap-2"><i class="fas fa-history"></i> View Interview History</span>
                    <i class="fas fa-chevron-down" id="historyChevron"></i>
                </button>
                <div id="historyPanel" class="hidden mt-4 max-h-96 overflow-y-auto bg-[#F4F6F9] rounded-xl p-4 border border-[#E8ECF0]">
                    <div id="historyContent" class="text-center text-slate-500">Loading...</div>
                </div>
            </div>
            
            <form id="jdForm" class="space-y-6">
                <div>
                    <label class="block text-sm font-semibold text-[#2D3E50] mb-3 flex items-center gap-2">
                        <i class="fas fa-user text-[#F7941D]"></i>
                        Candidate Name
                    </label>
                    <input type="text" id="candidateName" class="w-full p-4 bg-[#FFF8F0] border-2 border-[#FFD9A0] rounded-xl focus:ring-4 focus:ring-orange-200 focus:border-[#F7941D] outline-none transition-all text-slate-800 font-medium" placeholder="Enter candidate name" required>
                </div>

                <div>
                    <label class="block text-sm font-semibold text-[#2D3E50] mb-3 flex items-center gap-2">
                        <i class="fas fa-briefcase text-[#F7941D]"></i>
                        Job Title
                    </label>
                    <input type="text" id="jdTitle" class="w-full p-4 bg-[#FFF8F0] border-2 border-[#FFD9A0] rounded-xl focus:ring-4 focus:ring-orange-200 focus:border-[#F7941D] outline-none transition-all text-slate-800 font-medium" placeholder="Enter job title (e.g., Senior Software Engineer)" required>
                </div>

                <div>
                    <label class="block text-sm font-semibold text-[#2D3E50] mb-3 flex items-center gap-2">
                        <i class="fas fa-calendar-alt text-[#F7941D]"></i>
                        Years of Experience
                    </label>
                    <input type="number" id="years" class="w-full p-4 bg-[#FFF8F0] border-2 border-[#FFD9A0] rounded-xl focus:ring-4 focus:ring-orange-200 focus:border-[#F7941D] outline-none transition-all text-slate-800 font-medium" placeholder="Enter years of experience (e.g., 3)" min="0" step="0.5" required>
                </div>

                <div>
                    <label class="block text-sm font-semibold text-[#2D3E50] mb-3 flex items-center gap-2">
                        <i class="fas fa-question-circle text-[#F7941D]"></i>
                        Question Type
                    </label>
                    <div class="grid grid-cols-2 gap-3">
                        ${['Technical', 'Technical + Scenario Based', 'Technical + Coding', 'Behavioral', 'Competency-based', 'Situational', 'Skill-based', 'Mixed (All Types)'].map(type => `
                            <button type="button" onclick="selectQuestionType('${type}')" id="qtype-${type.replace(/\s+/g, '-')}"
                                class="py-3 px-4 rounded-xl border-2 transition-all text-sm font-semibold"
                                style="${type === 'Technical' ? 'background:#F7941D;color:#ffffff;border-color:#F7941D;box-shadow:0 4px 12px rgba(247,148,29,.35)' : 'background:#ffffff;color:#2D3E50;border-color:#E8ECF0'}">
                                ${type}
                            </button>
                        `).join('')}
                    </div>
                </div>

                <div>
                    <label class="block text-sm font-semibold text-[#2D3E50] mb-3 flex items-center gap-2">
                        <i class="fas fa-file-lines text-[#F7941D]"></i>
                        Job Description Content
                    </label>
                    <textarea id="jdContent" class="w-full h-48 p-4 bg-[#FFF8F0] border-2 border-[#FFD9A0] rounded-xl focus:ring-4 focus:ring-orange-200 focus:border-[#F7941D] outline-none transition-all resize-none text-slate-800" placeholder="Paste the job description here... Requirements, responsibilities, and key skills." required></textarea>
                </div>

                <button type="submit" class="w-full font-bold py-4 rounded-xl shadow-2xl transition-all flex items-center justify-center gap-2" style="background:#F7941D;color:#ffffff !important;border:none;cursor:pointer">
                    <i class="fas fa-rocket"></i> Start Interview Session
                </button>

                <div class="flex items-center justify-between bg-[#FFF8F0] border border-[#FFD9A0] rounded-xl px-4 py-3">
                    <div class="flex items-center gap-3">
                        <i class="fas fa-file-lines text-[#F7941D]"></i>
                        <span class="text-sm font-semibold text-[#2D3E50]">Transcription</span>
                        <span id="transcriptionStatus" class="px-2 py-0.5 rounded-full text-xs font-semibold bg-slate-200 text-slate-500">Disabled</span>
                    </div>
                    <div class="flex items-center gap-3">
                        <span id="transcriptionLabel" class="text-sm font-medium text-slate-500">Enable Transcription</span>
                        <button type="button" id="transcriptionToggle" onclick="toggleTranscription()" role="switch" aria-checked="false"
                            class="relative inline-flex w-12 h-6 items-center rounded-full transition-colors duration-300 focus:outline-none bg-slate-300">
                            <span id="transcriptionThumb" class="inline-block w-5 h-5 bg-white rounded-full shadow transform transition-transform duration-300 translate-x-0.5"></span>
                        </button>
                    </div>
                </div>
            </form>
        </div>
    `;
    
    appState.questionType = 'Technical';
    
    document.getElementById('jdForm').addEventListener('submit', handleJDSubmit);
}

function selectQuestionType(type) {
    appState.questionType = type;
    const types = ['Technical', 'Technical + Scenario Based', 'Technical + Coding', 'Behavioral', 'Competency-based', 'Situational', 'Skill-based', 'Mixed (All Types)'];
    types.forEach(t => {
        const btn = document.getElementById(`qtype-${t.replace(/\s+/g, '-')}`);
        if (!btn) return;
        if (t === type) {
            // Selected — orange background, white text
            btn.style.background   = '#F7941D';
            btn.style.color        = '#ffffff';
            btn.style.borderColor  = '#F7941D';
            btn.style.boxShadow    = '0 4px 12px rgba(247,148,29,.35)';
            btn.style.fontWeight   = '700';
        } else {
            // Unselected — white background, navy text
            btn.style.background   = '#ffffff';
            btn.style.color        = '#2D3E50';
            btn.style.borderColor  = '#E8ECF0';
            btn.style.boxShadow    = 'none';
            btn.style.fontWeight   = '500';
        }
    });
}

function toggleTranscription() {
    appState.transcriptionEnabled = !appState.transcriptionEnabled;
    const btn = document.getElementById('transcriptionToggle');
    const thumb = document.getElementById('transcriptionThumb');
    const status = document.getElementById('transcriptionStatus');
    const label = document.getElementById('transcriptionLabel');

    btn.setAttribute('aria-checked', appState.transcriptionEnabled);

    if (appState.transcriptionEnabled) {
        btn.classList.replace('bg-slate-300', 'bg-[#22c55e]');
        thumb.classList.replace('translate-x-0.5', 'translate-x-6');
        status.className = 'px-2 py-0.5 rounded-full text-xs font-semibold bg-green-100 text-green-700';
        status.textContent = 'Enabled';
        label.textContent = 'Disable Transcription';
        label.classList.replace('text-slate-500', 'text-green-600');
    } else {
        btn.classList.replace('bg-[#22c55e]', 'bg-slate-300');
        thumb.classList.replace('translate-x-6', 'translate-x-0.5');
        status.className = 'px-2 py-0.5 rounded-full text-xs font-semibold bg-slate-200 text-slate-500';
        status.textContent = 'Disabled';
        label.textContent = 'Enable Transcription';
        label.classList.replace('text-green-600', 'text-slate-500');
    }
}

async function handleJDSubmit(e) {
    e.preventDefault();
    const jd            = document.getElementById('jdContent').value;
    const yearsRaw      = document.getElementById('years').value;
    const candidateName = document.getElementById('candidateName').value;
    const jdTitle       = document.getElementById('jdTitle').value;

    if (!jd.trim() || !candidateName.trim() || !jdTitle.trim()) return;

    // FIX 3: Validate years — must be a non-negative number, not free text
    const years = parseFloat(yearsRaw);
    if (isNaN(years) || years < 0 || years > 60) {
        alert('Please enter a valid number for years of experience (e.g. 3 or 2.5, max 60).');
        return;
    }

    appState.jd            = jd;
    appState.years         = years;
    appState.candidateName = candidateName;
    appState.jdTitle       = jdTitle;

    // Derive experience level from years — this is what actually drives question complexity.
    // Previously hardcoded to 'Intermediate' which meant every candidate got the same level.
    appState.level = years < 2  ? 'Entry'
                   : years < 5  ? 'Mid'
                   : years < 9  ? 'Senior'
                   :              'Principal';

    appState.status = 'GENERATING_QUESTIONS';
    saveState();
    renderApp();

    try {
        const response = await fetch('/api/generate-questions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                jd,
                jd_title:      appState.jdTitle,
                candidate_name: appState.candidateName,
                level:         appState.level,
                questionType:  appState.questionType,
                years:         years
            })
        });

        if (!response.ok) throw new Error(`Server error: ${response.status}`);
        const data = await response.json();

        // FIX 3b: Validate questions array before starting the interview
        if (!Array.isArray(data.questions) || data.questions.length === 0) {
            throw new Error('No questions were returned. Please try again.');
        }
        const allValid = data.questions.every(q => q && q.question && q.topic);
        if (!allValid) throw new Error('Some questions are missing required fields.');

        // ISSUE 1 FIX: Go to instructions screen first — questions generated
        // in the background while candidate reads the instructions.
        appState.questions          = data.questions;
        appState.status             = 'INSTRUCTIONS';
        saveState();
        renderApp();
    } catch (err) {
        console.error('Question generation failed:', err);
        appState.error  = `Failed to generate questions: ${err.message}`;
        appState.status = 'IDLE';
        saveState();
        renderApp();
    }
}


function renderInstructions() {
    const mainContent = document.getElementById('mainContent');
    const hasCoding = appState.questionType && appState.questionType.toLowerCase().includes('coding');
    mainContent.innerHTML = `
        <div style="background:#fff;border:1px solid #E8ECF0;border-radius:20px;box-shadow:0 4px 24px rgba(0,0,0,.08);padding:32px;max-width:700px;width:100%">

            <!-- Header -->
            <div style="display:flex;align-items:center;gap:14px;margin-bottom:20px">
                <div style="width:48px;height:48px;border-radius:13px;background:linear-gradient(135deg,#F7941D,#E07B0A);display:flex;align-items:center;justify-content:center;flex-shrink:0;box-shadow:0 4px 12px rgba(247,148,29,.28)">
                    <i class="fas fa-clipboard-list" style="color:#fff;font-size:20px"></i>
                </div>
                <div>
                    <h2 style="font-size:22px;font-weight:800;color:#2D3E50;line-height:1">Interview Instructions</h2>
                    <p style="font-size:13px;color:#94A3B8;margin-top:4px">Read this carefully — it will make your interview much smoother</p>
                </div>
            </div>

            <!-- Section 1: How the interview works -->
            <div style="margin-bottom:10px">
                <div style="font-size:11px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:#F7941D;margin-bottom:10px">How It Works</div>
                <div style="display:flex;flex-direction:column;gap:8px">

                    <div style="display:flex;gap:14px;padding:14px 16px;background:#F4F6F9;border-radius:13px;border:1px solid #E8ECF0;align-items:flex-start">
                        <div style="width:34px;height:34px;border-radius:9px;background:#F7941D;display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:13px;font-weight:800;color:#fff;margin-top:1px">1</div>
                        <div>
                            <p style="font-weight:700;color:#1a2738;font-size:14px;margin-bottom:3px">The AI agent will read each question out loud</p>
                            <p style="font-size:13px;color:#64748B;line-height:1.65">
                                You will see an <span style="color:#F7941D;font-weight:600">orange pulsing circle</span> on screen while the agent is speaking.
                                Do <strong>not</strong> start answering yet — wait until the circle turns <span style="color:#ef4444;font-weight:600">red</span>.
                                The red circle means the microphone is now open and recording your voice.
                            </p>
                        </div>
                    </div>

                    <div style="display:flex;gap:14px;padding:14px 16px;background:#F4F6F9;border-radius:13px;border:1px solid #E8ECF0;align-items:flex-start">
                        <div style="width:34px;height:34px;border-radius:9px;background:#F7941D;display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:13px;font-weight:800;color:#fff;margin-top:1px">2</div>
                        <div>
                            <p style="font-weight:700;color:#1a2738;font-size:14px;margin-bottom:3px">Speak your answer clearly and at a normal pace</p>
                            <p style="font-size:13px;color:#64748B;line-height:1.65">
                                Talk the way you would in a real interview — no need to rush. The system waits for you to finish speaking
                                before it moves on. A natural pause of 2–3 seconds after your last sentence signals that you are done.
                                Aim to give <strong>at least 3–5 sentences</strong> per answer so the AI can evaluate you properly.
                            </p>
                        </div>
                    </div>

                    <div style="display:flex;gap:14px;padding:14px 16px;background:#F4F6F9;border-radius:13px;border:1px solid #E8ECF0;align-items:flex-start">
                        <div style="width:34px;height:34px;border-radius:9px;background:#F7941D;display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:13px;font-weight:800;color:#fff;margin-top:1px">3</div>
                        <div>
                            <p style="font-weight:700;color:#1a2738;font-size:14px;margin-bottom:3px">The agent will acknowledge your answer and move to the next question</p>
                            <p style="font-size:13px;color:#64748B;line-height:1.65">
                                After each answer the agent says a short phrase like <em>"Thank you, let me note that down."</em>
                                This is normal — it means your answer was received. The next question will follow automatically.
                                There are <strong>${appState.questions.length} questions</strong> in total.
                            </p>
                        </div>
                    </div>

                    ${hasCoding ? `
                    <div style="display:flex;gap:14px;padding:14px 16px;background:#EFF6FF;border-radius:13px;border:1.5px solid #BFDBFE;align-items:flex-start">
                        <div style="width:34px;height:34px;border-radius:9px;background:#2563EB;display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:13px;font-weight:800;color:#fff;margin-top:1px">
                            <i class="fas fa-code" style="font-size:12px"></i>
                        </div>
                        <div>
                            <p style="font-weight:700;color:#1e3a5f;font-size:14px;margin-bottom:3px">Coding questions use a built-in code editor</p>
                            <p style="font-size:13px;color:#3b5998;line-height:1.65">
                                For coding questions a text editor will appear on screen. Type your solution there, choose your preferred language,
                                and click <strong>Run Code</strong> to test it. When you are happy with your solution click <strong>Submit Code</strong>.
                                The agent will then ask you to explain your approach verbally.
                            </p>
                        </div>
                    </div>` : ''}

                </div>
            </div>

            <!-- Section 2: Voice commands -->
            <div style="margin-top:18px;margin-bottom:10px">
                <div style="font-size:11px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:#F7941D;margin-bottom:10px">Voice Commands — Say These Any Time</div>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                    ${[
                        { cmd: '"Can you repeat the question"',  icon: 'fa-redo',            desc: 'Hear the question again from the beginning' },
                        { cmd: '"Can you rephrase the question"',icon: 'fa-sync-alt',        desc: 'Get the same question reworded differently' },
                        { cmd: '"Can you simplify the question"',icon: 'fa-compress-alt',    desc: 'Get an easier, jargon-free version' },
                        { cmd: '"Can you skip this question"',   icon: 'fa-forward',         desc: 'Move to the next question — no penalty' },
                        { cmd: '"I don\'t know"',                icon: 'fa-question-circle', desc: 'Same as skip — agent moves on without judgement' },
                        { cmd: '"End the interview"',            icon: 'fa-stop-circle',     desc: 'Finish early and generate your report immediately' },
                    ].map(c => `
                        <div style="display:flex;gap:10px;padding:11px 13px;background:#F8FAFC;border:1.5px solid #E8ECF0;border-radius:11px;align-items:flex-start">
                            <i class="fas ${c.icon}" style="color:#F7941D;font-size:13px;margin-top:2px;flex-shrink:0"></i>
                            <div>
                                <span style="font-family:monospace;font-size:11px;font-weight:700;color:#2D3E50;background:#FFF3E0;padding:1px 6px;border-radius:4px">${c.cmd}</span>
                                <p style="font-size:12px;color:#64748B;margin-top:4px;line-height:1.5">${c.desc}</p>
                            </div>
                        </div>
                    `).join('')}
                </div>
            </div>

            <!-- Section 3: If something goes wrong -->
            <div style="margin-top:18px;margin-bottom:18px">
                <div style="font-size:11px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;color:#F7941D;margin-bottom:10px">Good to Know</div>
                <div style="display:flex;flex-direction:column;gap:7px">
                    <div style="display:flex;gap:10px;align-items:flex-start;padding:11px 14px;background:#F0FFF4;border:1.5px solid #BBF7D0;border-radius:11px">
                        <i class="fas fa-shield-alt" style="color:#15803D;font-size:13px;margin-top:2px;flex-shrink:0"></i>
                        <p style="font-size:13px;color:#166534;line-height:1.55"><strong>Your progress is auto-saved.</strong> If you accidentally refresh the page or lose your connection, the interview will resume exactly where you left off, including the current question.</p>
                    </div>
                    <div style="display:flex;gap:10px;align-items:flex-start;padding:11px 14px;background:#FFFBEB;border:1.5px solid #FDE68A;border-radius:11px">
                        <i class="fas fa-volume-up" style="color:#92400E;font-size:13px;margin-top:2px;flex-shrink:0"></i>
                        <p style="font-size:13px;color:#78350F;line-height:1.55"><strong>Use headphones if possible.</strong> Speaker audio can leak into your microphone and confuse the speech recognition. Headphones give the cleanest recording.</p>
                    </div>
                    <div style="display:flex;gap:10px;align-items:flex-start;padding:11px 14px;background:#F4F6F9;border:1.5px solid #E8ECF0;border-radius:11px">
                        <i class="fas fa-ban" style="color:#64748B;font-size:13px;margin-top:2px;flex-shrink:0"></i>
                        <p style="font-size:13px;color:#475569;line-height:1.55"><strong>Do not use the browser Back button</strong> during the interview — it will end your session. Use the <em>End Session</em> button on screen if you need to stop.</p>
                    </div>
                </div>
            </div>

            <!-- Microphone check banner -->
            <div style="display:flex;gap:12px;align-items:flex-start;background:#FFF8F0;border:1.5px solid #FFD9A0;border-radius:14px;padding:14px 16px;margin-bottom:20px">
                <i class="fas fa-microphone" style="color:#F7941D;font-size:18px;margin-top:2px;flex-shrink:0"></i>
                <div>
                    <p style="font-size:14px;font-weight:700;color:#92400E;margin-bottom:3px">Check your microphone before starting</p>
                    <p style="font-size:13px;color:#78350F;line-height:1.55">
                        Make sure your microphone is plugged in and your browser has permission to use it.
                        When you click Start, the browser may show a permission popup — click <strong>Allow</strong>.
                        If you see a blocked microphone icon in the address bar, click it and allow access, then refresh the page.
                    </p>
                </div>
            </div>

            <button onclick="handleInstructionsReady()" class="w-full font-bold py-4 rounded-xl shadow-2xl transition-all flex items-center justify-center gap-3 text-lg" style="background:linear-gradient(135deg,#F7941D,#E07B0A);color:#ffffff !important;border:none;cursor:pointer;letter-spacing:.3px" onmouseover="this.style.transform='translateY(-2px)';this.style.boxShadow='0 10px 28px rgba(247,148,29,.45)'" onmouseout="this.style.transform='none';this.style.boxShadow=''">
                <i class="fas fa-microphone"></i>
                I have read the instructions — Start My Interview
            </button>
        </div>
    `;
}

async function handleInstructionsReady() {
    // BUG FIX: handleJDSubmit already generated and stored questions in
    // appState.questions before navigating to the instructions screen.
    // Re-fetching here wasted an extra API call and could return a different
    // set of questions than the ones cached during setup.
    if (appState.questions && appState.questions.length > 0) {
        appState.status             = 'INTERVIEWING';
        appState.currentIndex       = 0;
        appState.interviewStartTime = Date.now();
        saveState();
        renderApp();
        startInterviewCycle();
        return;
    }

    // Fallback: questions missing (e.g. page was refreshed mid-instructions)
    appState.status = 'GENERATING_QUESTIONS';
    saveState();
    renderApp();

    try {
        const response = await fetch('/api/generate-questions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                jd:             appState.jd,
                jd_title:       appState.jdTitle,
                candidate_name: appState.candidateName,
                level:          appState.level,
                questionType:   appState.questionType,
                years:          appState.years
            })
        });

        if (!response.ok) throw new Error(`Server error: ${response.status}`);
        const data = await response.json();

        if (!Array.isArray(data.questions) || data.questions.length === 0)
            throw new Error('No questions returned from server.');
        if (!data.questions.every(q => q && q.question && q.topic))
            throw new Error('Some questions are missing required fields.');

        appState.questions          = data.questions;
        appState.status             = 'INTERVIEWING';
        appState.currentIndex       = 0;
        appState.interviewStartTime = Date.now();
        saveState();
        renderApp();
        startInterviewCycle();
    } catch (err) {
        console.error('Question generation failed:', err);
        appState.error  = `Failed to generate questions: ${err.message}`;
        appState.status = 'IDLE';
        saveState();
        renderApp();
    }
}


function renderGeneratingQuestions() {
    const mainContent = document.getElementById('mainContent');
    mainContent.innerHTML = `
        <div class="flex flex-col items-center gap-6 mt-20">
            <div class="relative">
                <div class="w-24 h-24 border-8 border-white/30 border-t-white rounded-full animate-spin"></div>
                <div class="absolute inset-0 flex items-center justify-center">
                    <i class="fas fa-brain text-white text-2xl"></i>
                </div>
            </div>
            <div class="text-center bg-white/90 backdrop-blur-md p-6 rounded-2xl shadow-2xl border border-white/30">
                <h2 class="text-2xl font-bold text-[#2D3E50]">Processing Job Description</h2>
                <p class="text-slate-600 max-w-sm mt-2">✨ AI is generating custom interview questions based on the requirements.</p>
            </div>
        </div>
    `;
}

function renderEvaluating() {
    const mainContent = document.getElementById('mainContent');
    mainContent.innerHTML = `
        <div class="flex flex-col items-center gap-6 mt-20">
            <div class="w-24 h-24 bg-white/20 backdrop-blur-md rounded-full flex items-center justify-center animate-bounce shadow-2xl border border-white/30">
                <i class="fas fa-chart-line text-white text-3xl"></i>
            </div>
            <div class="text-center bg-white/90 backdrop-blur-md p-6 rounded-2xl shadow-2xl border border-white/30">
                <h2 class="text-2xl font-bold text-[#2D3E50]">Compiling Evaluation Report</h2>
                <p class="text-slate-600">📊 Calculating core competencies and sentiment scores...</p>
            </div>
        </div>
    `;
}

// Continue in next part due to length...

function renderInterviewRoom() {
    const mainContent = document.getElementById('mainContent');
    const currentQuestion = appState.questions[appState.currentIndex];
    const progressPercent = Math.round(((appState.currentIndex + 1) / appState.questions.length) * 100);
    
    mainContent.innerHTML = `
        <div class="max-w-4xl w-full bg-white rounded-3xl shadow-2xl overflow-hidden border border-slate-100 flex flex-col md:flex-row h-[600px]">
            <div class="w-full md:w-1/3 bg-[#2D3E50] p-8 text-white flex flex-col" style="overflow:hidden">
                <button onclick="handleBackToSetup()" class="mb-4 px-4 py-2 bg-white/15 hover:bg-white/25 text-white border border-white/30 hover:border-white/50 rounded-xl transition-all flex items-center gap-2 text-sm font-bold" style="color:#ffffff !important">
                    <i class="fas fa-arrow-left"></i> Back to Setup
                </button>
                <h3 class="text-xl font-bold mb-4 flex items-center gap-2">
                    <i class="fas fa-microphone-lines text-[#F7941D]"></i>
                    Active Session
                </h3>
                <div class="mb-6">
                    <div class="flex justify-between text-xs mb-2">
                        <span class="text-white/70">Progress</span>
                        <span class="text-[#F7941D] font-bold">${appState.currentIndex + 1}/${appState.questions.length}</span>
                    </div>
                    <div class="w-full bg-[#1C2B3A] rounded-full h-2">
                        <div class="bg-[#F7941D] h-2 rounded-full transition-all" style="width: ${progressPercent}%"></div>
                    </div>
                </div>

                <!-- Question list — scrolls independently -->
                <div style="display:flex;flex-direction:column;gap:10px;flex:1;overflow-y:auto;overflow-x:hidden;min-height:0;word-break:break-word">
                    ${appState.questions.map((q, idx) => {
                        const isCurrent = idx === appState.currentIndex;
                        const isDone    = idx < appState.currentIndex;
                        const numStyle  = isCurrent
                            ? 'width:38px;height:38px;border-radius:50%;border:2px solid #F7941D;color:#F7941D;font-weight:800;display:flex;align-items:center;justify-content:center;flex-shrink:0;transform:scale(1.1);font-size:14px'
                            : isDone
                            ? 'width:38px;height:38px;border-radius:50%;background:#22c55e;border:2px solid #22c55e;color:#fff;font-weight:800;display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:14px'
                            : 'width:38px;height:38px;border-radius:50%;border:2px solid rgba(255,255,255,0.25);color:rgba(255,255,255,0.5);font-weight:700;display:flex;align-items:center;justify-content:center;flex-shrink:0;font-size:14px';
                        const textStyle = isCurrent
                            ? 'color:#ffffff;font-weight:700'
                            : isDone
                            ? 'color:rgba(255,255,255,0.7)'
                            : 'color:rgba(255,255,255,0.6)';
                        return '<div style="display:flex;align-items:center;gap:12px">'
                            + '<div style="'+numStyle+'">'+(isDone ? '<i class="fas fa-check" style="font-size:12px"></i>' : idx+1)+'</div>'
                            + '<div style="flex:1;min-width:0;'+textStyle+'">'
                            + '<div style="font-size:13px;font-weight:600;line-height:1.2">'+q.topic+'</div>'
                            + '<div style="font-size:11px;margin-top:2px;opacity:0.7">'+q.difficulty+'</div>'
                            + '</div></div>';
                    }).join('')}
                </div>

                <!-- Tips box — scrolls independently, fixed max height -->
                <div style="max-height:200px;overflow-y:auto;overflow-x:hidden;flex-shrink:0;margin-top:10px">
                    <div class="bg-[#1C2B3A] rounded-lg p-4 border border-[#3a4f63]">
                    <h4 class="text-sm font-bold mb-3 flex items-center gap-2 text-white">
                        <i class="fas fa-lightbulb text-yellow-400"></i> Quick Tips
                    </h4>
                    <ul class="text-xs space-y-2">
                        <li style="color:rgba(255,255,255,0.85);display:flex;gap:7px;align-items:flex-start">
                            <i class="fas fa-circle" style="color:#F7941D;font-size:5px;margin-top:5px;flex-shrink:0"></i>
                            <span>Wait for the <span style="color:#F7941D;font-weight:600">orange circle</span> to turn <span style="color:#ef4444;font-weight:600">red</span> before you speak</span>
                        </li>
                        <li style="color:rgba(255,255,255,0.85);display:flex;gap:7px;align-items:flex-start">
                            <i class="fas fa-circle" style="color:#F7941D;font-size:5px;margin-top:5px;flex-shrink:0"></i>
                            <span>Give at least 3–5 sentences — short answers score lower</span>
                        </li>
                        <li style="color:rgba(255,255,255,0.85);display:flex;gap:7px;align-items:flex-start">
                            <i class="fas fa-circle" style="color:#F7941D;font-size:5px;margin-top:5px;flex-shrink:0"></i>
                            <span>Pause naturally when done — the system detects silence</span>
                        </li>
                        <li style="color:rgba(255,255,255,0.85);display:flex;gap:7px;align-items:flex-start">
                            <i class="fas fa-circle" style="color:#F7941D;font-size:5px;margin-top:5px;flex-shrink:0"></i>
                            <span>Use <span style="color:#F7941D;font-weight:600">Pause Agent</span> to stop the agent mid-speech — click Resume or say <span style="font-family:monospace;color:#F7941D">"Can you continue"</span></span>
                        </li>
                    </ul>
                    <div style="border-top:1px solid rgba(255,255,255,0.08);margin-top:12px;padding-top:10px">
                        <p style="font-size:10px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:rgba(255,255,255,0.4);margin-bottom:8px">Voice Commands</p>
                        <ul style="display:flex;flex-direction:column;gap:8px">
                            ${[
                                ['"Can you repeat the question"',  'Hear the question again'],
                                ['"Can you rephrase the question"','Get it reworded differently'],
                                ['"Can you simplify the question"','Get a simpler version'],
                                ['"Can you skip this question"',   'Move to the next question'],
                                ['"End the interview"',            'Finish and get your report'],
                            ].map(([cmd, desc]) => `
                                <li style="display:flex;flex-direction:column;gap:2px">
                                    <span style="font-family:monospace;font-size:9.5px;font-weight:700;color:#F7941D">${cmd}</span>
                                    <span style="color:rgba(255,255,255,0.5);font-size:10px;line-height:1.4;padding-left:2px">${desc}</span>
                                </li>
                            `).join('')}
                        </ul>
                    </div>
                </div>
                </div>
                <div class="mt-4 pt-4 border-t border-[#3a4f63]" style="flex-shrink:0">
                    <div class="flex items-center gap-3 mb-3">
                        <div class="bg-red-500 w-3 h-3 rounded-full pulse-animation"></div>
                        <p class="text-white/60 text-sm font-medium uppercase tracking-wider">Live Evaluation</p>
                    </div>
                    <button onclick="handleEndSession()" id="endSessionBtn"
                        style="width:100%;padding:10px 16px;background:rgba(220,38,38,0.15);border:1.5px solid rgba(220,38,38,0.4);border-radius:12px;color:#fca5a5;font-size:13px;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:8px;transition:all .2s"
                        onmouseover="this.style.background='rgba(220,38,38,0.28)';this.style.borderColor='rgba(220,38,38,0.7)'"
                        onmouseout="this.style.background='rgba(220,38,38,0.15)';this.style.borderColor='rgba(220,38,38,0.4)'">
                        <i class="fas fa-stop-circle"></i> End Session
                    </button>
                </div>
            </div>
            
            <div class="flex-1 p-10 flex flex-col items-center justify-start text-center relative overflow-y-auto max-h-[600px]">
                ${appState.isEvaluating ? `
                    <div class="animate-pulse flex flex-col items-center">
                        <div class="w-24 h-24 bg-[#FFF3E0] rounded-full flex items-center justify-center mb-6">
                            <i class="fas fa-brain text-[#F7941D] text-4xl"></i>
                        </div>
                        <h2 class="text-2xl font-bold text-slate-800">Analyzing Response...</h2>
                        <p class="text-slate-500 mt-2">AI is evaluating your technical depth.</p>
                    </div>
                ` : `
                    <div class="mb-8">
                        <div class="w-32 h-32 rounded-full mx-auto flex items-center justify-center transition-all relative ${
                            appState.isPaused   ? 'bg-slate-500 scale-100' :
                            appState.isSpeaking ? 'bg-[#F7941D] scale-110' : 
                            appState.isListening ? 'bg-red-500 scale-110' : 'bg-[#2D3E50]'
                        }">
                            ${appState.isListening && !appState.isPaused ? '<div class="absolute inset-0 rounded-full bg-red-500/30 pulse-animation scale-150"></div>' : ''}
                            <i class="${
                                appState.isPaused    ? 'fas fa-pause' :
                                appState.isSpeaking  ? 'fas fa-volume-up' : 
                                appState.isListening ? 'fas fa-microphone' : 'fas fa-user-tie'
                            }" style="font-size:2.5rem;color:#ffffff"></i>
                        </div>
                        <p style="margin-top:20px;font-weight:700;color:#2D3E50;text-transform:uppercase;letter-spacing:3px;font-size:11px">
                            ${appState.isPaused ? 'Paused' : appState.isSpeaking ? 'Agent Speaking' : appState.isListening ? 'Listening to You' : 'Waiting...'}
                        </p>

                        <!-- Pause / Resume button -->
                        ${!appState.isEvaluating ? `
                            ${appState.isPaused ? `
                                <div style="margin-top:20px;display:flex;flex-direction:column;align-items:center;gap:10px">
                                    <button onclick="handleResume()"
                                        style="padding:11px 32px;background:#22c55e;border:none;border-radius:12px;color:#fff;font-size:14px;font-weight:700;cursor:pointer;display:flex;align-items:center;gap:8px;box-shadow:0 4px 14px rgba(34,197,94,0.35);transition:all .2s"
                                        onmouseover="this.style.transform='translateY(-2px)';this.style.boxShadow='0 8px 20px rgba(34,197,94,0.45)'"
                                        onmouseout="this.style.transform='none';this.style.boxShadow='0 4px 14px rgba(34,197,94,0.35)'">
                                        <i class="fas fa-play"></i> Resume Question
                                    </button>
                                    <p style="font-size:12px;color:#94A3B8">or say <span style="font-family:monospace;color:#F7941D;font-weight:600">"Can you continue"</span></p>
                                </div>
                            ` : appState.isSpeaking ? `
                                <div style="margin-top:16px">
                                    <button onclick="handlePause()"
                                        style="padding:9px 24px;background:rgba(100,116,139,0.15);border:1.5px solid rgba(100,116,139,0.35);border-radius:10px;color:#64748B;font-size:13px;font-weight:600;cursor:pointer;display:flex;align-items:center;gap:7px;margin:0 auto;transition:all .2s"
                                        onmouseover="this.style.background='rgba(100,116,139,0.25)';this.style.borderColor='rgba(100,116,139,0.6)'"
                                        onmouseout="this.style.background='rgba(100,116,139,0.15)';this.style.borderColor='rgba(100,116,139,0.35)'">
                                        <i class="fas fa-pause"></i> Pause Agent
                                    </button>
                                </div>
                            ` : ''}
                        ` : ''}
                    </div>
                    
                    <div class="space-y-4 w-full">
                        <h2 class="text-2xl font-semibold text-slate-800 leading-tight">${esc(currentQuestion.question)}</h2>
                        
                        ${appState.isCodingQuestion && !appState.awaitingCodeExplanation ? `
                            <div class="w-full space-y-3">
                                <div class="flex items-center gap-3">
                                    <label class="text-sm font-semibold text-slate-700">Language:</label>
                                    <select id="languageSelect" onchange="handleLanguageChange()" class="px-3 py-2 border-2 border-slate-300 rounded-lg focus:border-[#F7941D] outline-none">
                                        ${[['python','Python'],['java','Java'],['cpp','C++'],['c','C'],['javascript','JavaScript'],['typescript','TypeScript'],['go','Go'],['rust','Rust'],['ruby','Ruby'],['php','PHP']].map(([v,l]) =>
                                            `<option value="${v}"${appState.selectedLanguage === v ? ' selected' : ''}>${l}</option>`
                                        ).join('')}
                                    </select>
                                </div>
                                <textarea id="codeInput" class="w-full h-64 px-4 py-3 bg-[#2D3E50] text-green-400 rounded-xl font-mono text-sm resize-none focus:outline-none focus:ring-2 focus:ring-[#F7941D]" placeholder="Write your code here..."></textarea>
                                <div class="flex gap-2">
                                    <button onclick="handleRunCode()" class="flex-1 px-6 py-3 rounded-xl transition-colors font-semibold flex items-center justify-center gap-2" style="background:#16a34a;color:#ffffff !important;border:none;cursor:pointer" ${appState.isExecuting ? 'disabled' : ''}>
                                        <i class="fas ${appState.isExecuting ? 'fa-spinner fa-spin' : 'fa-play'}"></i> ${appState.isExecuting ? 'Running...' : 'Run Code'}
                                    </button>
                                    <button onclick="handleCodeSubmit()" class="flex-1 px-6 py-3 rounded-xl transition-colors font-semibold flex items-center justify-center gap-2" style="background:#F7941D;color:#ffffff !important;border:none;cursor:pointer">
                                        <i class="fas fa-check"></i> Submit Code
                                    </button>
                                </div>
                                ${appState.codeOutput ? `
                                    <div class="bg-[#2D3E50] text-white p-4 rounded-xl">
                                        <div class="flex items-center gap-2 mb-2">
                                            <i class="fas fa-terminal text-green-400"></i>
                                            <span class="text-sm font-semibold">Output:</span>
                                        </div>
                                        <pre class="text-sm font-mono whitespace-pre-wrap">${appState.codeOutput}</pre>
                                    </div>
                                ` : ''}
                            </div>
                        ` : `
                            <div class="h-24 overflow-y-auto px-4 py-3 ${appState.transcriptionEnabled ? 'bg-slate-50' : 'bg-slate-100'} rounded-xl italic ${appState.transcriptionEnabled ? 'text-slate-600' : 'text-slate-400'} text-lg">
                                ${appState.transcriptionEnabled ? (
                                    appState.interimTranscript || appState.accumulatedTranscript ? 
                                    `"${appState.interimTranscript || appState.accumulatedTranscript}"` : 
                                    '<span class="opacity-30">Your answer will appear here...</span>'
                                ) : '<span class="opacity-30">Transcription disabled (but still recording)</span>'}
                            </div>
                            ${!appState.isListening && !appState.isSpeaking && !appState.isPaused ? `
                                <button onclick="handleRetryListening()" class="mt-8 px-6 py-3 rounded-full transition-colors flex items-center gap-2 mx-auto" style="background:#2D3E50;color:#ffffff !important;border:none;cursor:pointer">
                                    <i class="fas fa-redo"></i> Retry Recording
                                </button>
                            ` : ''}
                        `}
                    </div>
                `}
            </div>
        </div>
    `;
}

async function handleEndSession() {
    // Confirm before ending
    const btn = document.getElementById('endSessionBtn');
    if (btn) {
        if (btn.dataset.confirm !== 'yes') {
            btn.dataset.confirm = 'yes';
            btn.innerHTML = '<i class="fas fa-exclamation-triangle"></i> Tap again to confirm';
            btn.style.background = 'rgba(220,38,38,0.35)';
            btn.style.borderColor = 'rgba(220,38,38,0.8)';
            btn.style.color = '#ffffff';
            setTimeout(() => {
                btn.dataset.confirm = '';
                btn.innerHTML = '<i class="fas fa-stop-circle"></i> End Session';
                btn.style.background = 'rgba(220,38,38,0.15)';
                btn.style.borderColor = 'rgba(220,38,38,0.4)';
                btn.style.color = '#fca5a5';
            }, 3000);
            return;
        }
    }

    // Stop any active recognition
    if (appState.recognizer) {
        try { appState.recognizer.stopContinuousRecognitionAsync(); } catch(_) {}
        appState.recognizer = null;
    }
    stopSpeaking();   // immediately cut off any TTS that is currently playing
    appState.isListening = false;
    appState.isPaused    = false;

    // If no answers at all, just go back to setup
    if (appState.history.length === 0) {
        appState.status = 'IDLE';
        saveState();
        renderApp();
        return;
    }

    // Generate report with whatever answers exist so far
    appState.isSpeaking = true;
    renderApp();
    await speakText('Ending the session now. Let me compile your evaluation based on the questions answered so far.');
    appState.isSpeaking = false;
    appState.interviewEndTime = Date.now();
    appState.status = 'EVALUATING';
    saveState();
    renderApp();

    try {
        const res = await fetch('/api/generate-report', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                history:        appState.history,
                jd:             appState.jd,
                candidate_name: appState.candidateName || 'Anonymous',
                jd_title:       appState.jdTitle       || 'General Position',
                hr_name:        appState.hrName         || 'Unknown',
                years:          appState.years          || 0,
                question_type:  appState.questionType   || 'Technical'
            })
        });
        appState.report = await res.json();
    } catch (_) {
        appState.report = {};
    }

    appState.status = 'COMPLETED';
    saveState();
    renderApp();
}

async function startInterviewCycle() {
    // Refresh token in the background — don't block the question from starting.
    // If the token is still valid, loadConfig() returns instantly from cache.
    // If it has expired, the refresh happens silently while TTS is playing.
    loadConfig().catch(e => console.warn('[startInterviewCycle] token refresh failed:', e));

    const currentQuestion = appState.questions[appState.currentIndex];

    // FIX 2b: Guard against missing or malformed question data
    if (!currentQuestion || !currentQuestion.question) {
        console.error('Invalid question at index', appState.currentIndex, currentQuestion);
        appState.error  = 'Something went wrong loading the next question. Please try again.';
        appState.status = 'IDLE';
        renderApp();
        return;
    }

    // Check category field for coding questions
    appState.isCodingQuestion = currentQuestion.category === 'coding' || currentQuestion.category === 'programming';
    appState.codeInput = '';
    appState.transcript = '';
    appState.interimTranscript = '';
    appState.accumulatedTranscript = '';
    appState.awaitingCodeExplanation = false;
    appState.awaitingDoneConfirmation = false;
    appState.rephraseCount = 0;
    appState.clarificationCount = 0;
    appState.nudgeIssued = false;
    appState.isPaused = false;
    appState.lastQuestion = currentQuestion.question;
    appState.selectedLanguage = 'python';
    appState.codeOutput = '';
    appState.isExecuting = false;
    
    if (!appState.questionChangeHistory.has(currentQuestion.id)) {
        appState.questionChangeHistory.set(currentQuestion.id, { changeCount: 0 });
    }
    
    renderApp();
    
    // Welcome message on first question
    if (appState.currentIndex === 0) {
        appState.isSpeaking = true;
        renderApp();
        await speakText(`Hello ${appState.candidateName}, welcome to your interview for the ${appState.jdTitle} position. I'll be asking you ${appState.questions.length} questions today. Let's begin with the first question.`);
        appState.isSpeaking = false;
        renderApp();
    }
    
    appState.isSpeaking = true;
    renderApp();
    
    // Human-like introduction for coding vs theoretical questions
    if (appState.isCodingQuestion) {
        await speakText(`Alright, here's a coding question for you. ${currentQuestion.question} Please write your solution in the code editor that has appeared below, then click Submit Code when you are done.`);
    } else {
        await speakText(currentQuestion.question);
    }
    
    appState.isSpeaking = false;
    renderApp();
    
    if (!appState.isCodingQuestion) {
        await startListening();
    }
}

// ISSUE 2 FIX: Unlock AudioContext on first user gesture so autoplay works.
// Browsers block audio until the user has clicked something. We create and
// resume an AudioContext on the very first click anywhere on the page.
let _audioUnlocked = false;
document.addEventListener('click', () => {
    if (_audioUnlocked) return;
    _audioUnlocked = true;
    try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        ctx.resume().catch(() => {});
    } catch (_) {}
}, { once: false });

// Global handle to the currently playing TTS audio element.
// Keeping this at module level lets stopSpeaking() reach it from anywhere
// (End Session, Back to Setup, voice END_INTERVIEW command) and immediately
// silence it — without this, the audio object is unreachable once speakText returns.
let _currentAudio = null;

function stopSpeaking() {
    if (_currentAudio) {
        try {
            _currentAudio.pause();
            _currentAudio.currentTime = 0;
            // If the src is an object URL, revoke it to release memory
            if (_currentAudio.src && _currentAudio.src.startsWith('blob:')) {
                URL.revokeObjectURL(_currentAudio.src);
            }
        } catch (_) {}
        _currentAudio = null;
    }
    appState.isSpeaking = false;
}

async function speakText(text) {
    // ISSUE 2 FIX a: Always refresh token — original was using a token that
    // Only block on token fetch if we don't have one yet.
    // If the token is valid, this returns immediately from cache.
    // If it has expired, we refresh now — the rare blocking case.
    if (!appState.speechToken || Date.now() >= tokenExpiry) {
        await loadConfig();
    }

    if (!appState.speechToken || !appState.speechRegion) {
        console.warn('[speakText] No token/region — skipping TTS');
        showSpeechFallback(text);
        return;
    }

    const ssml = `<speak version='1.0' xml:lang='en-US'><voice xml:lang='en-US' name='en-US-GuyNeural'><prosody rate="0.9" pitch="0%">${text}</prosody></voice></speak>`;
    const url  = `https://${appState.speechRegion}.tts.speech.microsoft.com/cognitiveservices/v1`;
    const hdrs = (tok) => ({
        'Authorization':             `Bearer ${tok}`,
        'Content-Type':              'application/ssml+xml',
        'X-Microsoft-OutputFormat':  'audio-24khz-160kbitrate-mono-mp3'
    });

    try {
        let response = await fetch(url, { method: 'POST', headers: hdrs(appState.speechToken), body: ssml });

        // ISSUE 2 FIX b: If 401, force-refresh token and retry once
        if (response.status === 401) {
            tokenCache  = null;
            tokenExpiry = 0;
            await loadConfig();
            response = await fetch(url, { method: 'POST', headers: hdrs(appState.speechToken), body: ssml });
        }

        if (!response.ok) throw new Error(`TTS HTTP ${response.status}`);

        const audioBlob = await response.blob();
        const audioUrl  = URL.createObjectURL(audioBlob);
        const audio     = new Audio(audioUrl);
        _currentAudio   = audio;   // expose globally so stopSpeaking() can reach it
        audio.volume    = 1.0;

        return new Promise((resolve) => {
            audio.onended = () => { _currentAudio = null; URL.revokeObjectURL(audioUrl); resolve(); };
            audio.onerror = () => { _currentAudio = null; URL.revokeObjectURL(audioUrl); showSpeechFallback(text); resolve(); };

            // ISSUE 2 FIX c: If autoplay is blocked, show the text visually
            // so the interview is not completely broken in restricted environments
            audio.play().catch((err) => {
                console.warn('[speakText] Autoplay blocked:', err.message);
                URL.revokeObjectURL(audioUrl);
                showSpeechFallback(text);
                resolve();
            });
        });

    } catch (error) {
        console.error('[speakText] error:', error);
        showSpeechFallback(text);
        return Promise.resolve();
    }
}

// ISSUE 2 FIX d: Visual fallback — shows question text on screen when TTS fails
function showSpeechFallback(text) {
    // Only show for questions/important messages, not short acknowledgements
    if (text.length < 30) return;
    let box = document.getElementById('speechFallbackBox');
    if (!box) {
        box = document.createElement('div');
        box.id = 'speechFallbackBox';
        box.style.cssText = [
            'position:fixed', 'bottom:80px', 'left:50%',
            'transform:translateX(-50%)',
            'max-width:540px', 'width:90%',
            'background:rgba(30,27,75,0.95)',
            'color:#e0e7ff', 'padding:16px 20px',
            'border-radius:16px', 'font-size:14px',
            'line-height:1.6', 'z-index:9998',
            'box-shadow:0 8px 32px rgba(0,0,0,0.4)',
            'border:1px solid rgba(99,102,241,0.4)'
        ].join(';');
        document.body.appendChild(box);
    }
    box.innerHTML = `<div style="font-size:11px;color:#a5b4fc;margin-bottom:6px;font-weight:600;">🔇 AUDIO UNAVAILABLE — QUESTION TEXT</div><div>${text}</div>`;
    box.style.display = 'block';
    // Auto-hide after a generous read time
    clearTimeout(box._t);
    box._t = setTimeout(() => { box.style.display = 'none'; }, Math.max(5000, text.length * 60));
}

// ═════════════════════════════════════════════════════════════════════════════
// INTELLIGENT END-OF-SPEECH ENGINE
//
// Two separate tracks run in parallel on every silence event:
//
//  TRACK 1 — Command detection (fast, 1500ms silence)
//      Checks locally whether the text matches any known voice command.
//      Commands are short phrases (< 15 words) so they get their own fast
//      silence window. If a command is detected the recognizer stops
//      immediately and processResponse() handles it via the backend intent API.
//
//  TRACK 2 — Answer detection (smart, 2800ms silence)
//      Only activates when no command was detected. Applies three gates:
//        a) Minimum 20 words spoken (short bursts = mid-thought pauses)
//        b) Sentence completeness check (trailing conjunctions = still going)
//        c) One silent nudge before giving up, extending window to 3500ms
// ═════════════════════════════════════════════════════════════════════════════

// ── Local command pattern matcher ─────────────────────────────────────────────
// These mirror the backend /api/detect-intent patterns but run client-side
// so commands are caught immediately without a network round-trip delay.
// ─────────────────────────────────────────────────────────────────────────────
// COMMAND PATTERN RULES
//
// ONLY these five commands are supported. Every pattern uses both ^ (start)
// and $ (end) anchors so the ENTIRE utterance must match — a command phrase
// that appears inside a real answer (e.g. "I don't know why Python uses the
// GIL") will NOT trigger a command.
//
// Supported commands:
//   REPEAT_REQUEST   — hear the question again
//   REPHRASE_REQUEST — get the question reworded
//   SIMPLIFY_REQUEST — get an easier version of the question
//   SKIP_REQUEST     — move to the next question / I don't know
//   END_INTERVIEW    — finish early and generate report
//
// Anything that does not match one of these patterns is treated as an ANSWER.
// ─────────────────────────────────────────────────────────────────────────────
// COMMAND_PATTERNS — only complete request phrases trigger commands.
// Bare words like "repeat", "skip", "simplify" alone never fire so that
// a candidate saying "let me repeat — I was working at..." or
// "to simplify my answer..." does not accidentally hijack the interview.
const COMMAND_PATTERNS = {

    // ── REPEAT ────────────────────────────────────────────────────────────────
    // Triggers: "can you repeat the question", "could you say that again", etc.
    REPEAT_REQUEST: [
        /^can\s+(you|u)\s+(please\s+)?(repeat|repeat the question|say (it|that|the question) again|read (it|the question) again)[.?!]?$/i,
        /^could\s+you\s+(please\s+)?(repeat|repeat the question|say (it|that) again)(\s+for me)?[.?!]?$/i,
        /^please\s+(repeat|say it again|say the question again)(\s+the\s+question)?[.?!]?$/i,
        /^(repeat the question|say (that|it|the question) again|read the question again)[.?!]?$/i,
        /^(pardon|come again|what was the question)[.?!]?$/i,
        /^i\s+(missed|didn'?t\s+catch|didn'?t\s+hear)\s+(that|the question)[.?!]?$/i,
        /^(sorry\s+)?(can|could)\s+you\s+repeat\s+(that|the question)[.?!]?$/i,
        /^i\s+didn'?t\s+get\s+that[.?!]?$/i,
    ],

    // ── REPHRASE ──────────────────────────────────────────────────────────────
    // Triggers: "can you rephrase the question", "could you word it differently", etc.
    REPHRASE_REQUEST: [
        /^can\s+(you|u)\s+(please\s+)?rephrase(\s+(the|this)\s+question)?[.?!]?$/i,
        /^could\s+you\s+(please\s+)?rephrase(\s+(the|this)\s+question)?[.?!]?$/i,
        /^please\s+rephrase(\s+(the|this)\s+question)?[.?!]?$/i,
        /^rephrase\s+(the|this)\s+question[.?!]?$/i,
        /^(can|could)\s+(you|u)\s+(say|put|word)\s+it\s+(differently|another way)[.?!]?$/i,
        /^(can|could)\s+(you|u)\s+reword\s+(the|this)\s+question[.?!]?$/i,
    ],

    // ── SIMPLIFY ──────────────────────────────────────────────────────────────
    // Triggers: "can you simplify the question", "could you make it easier", etc.
    SIMPLIFY_REQUEST: [
        /^can\s+(you|u)\s+(please\s+)?simplify(\s+(the|this)\s+question)?[.?!]?$/i,
        /^could\s+you\s+(please\s+)?simplify(\s+(the|this)\s+question)?[.?!]?$/i,
        /^please\s+simplify(\s+(the|this)\s+question)?[.?!]?$/i,
        /^simplify\s+(the|this)\s+question[.?!]?$/i,
        /^(can|could)\s+(you|u)\s+make\s+it\s+(simpler|easier)[.?!]?$/i,
        /^(can|could)\s+(you|u)\s+explain\s+it\s+in\s+simpler\s+terms[.?!]?$/i,
        /^i\s+(don'?t|can'?t)\s+understand\s+(the|this)\s+question[.?!]?$/i,
        /^the\s+question\s+is\s+too\s+(complex|complicated|difficult|hard|technical)[.?!]?$/i,
        /^(this|that)\s+(question\s+)?is\s+too\s+(complex|complicated|difficult|hard|technical)[.?!]?$/i,
    ],

    // ── SKIP ─────────────────────────────────────────────────────────────────
    // Triggers: "can you skip this question", "I don't know", "next question", etc.
    SKIP_REQUEST: [
        /^(can|could)\s+(you|u|we|i)\s+(please\s+)?skip(\s+(this|the)\s+question)?[.?!]?$/i,
        /^(let'?s|i\s+want\s+to|i'?d\s+like\s+to)\s+skip(\s+(this|the)\s+question)?[.?!]?$/i,
        /^skip\s+(this|the)\s+question[.?!]?$/i,
        /^i\s+don'?t\s+know(\s+(this|the\s+answer|how\s+to\s+answer(\s+this)?))?[.?!]?$/i,
        /^i\s+have\s+no\s+idea[.?!]?$/i,
        /^(can|could)\s+(i|we)\s+(pass|move\s+on)(\s+from\s+this)?[.?!]?$/i,
        /^next\s+question[.?!]?$/i,
        /^move\s+on[.?!]?$/i,
        /^i\s+can'?t\s+answer\s+(this|this\s+question)?[.?!]?$/i,
    ],

    // ── END INTERVIEW ─────────────────────────────────────────────────────────
    END_INTERVIEW: [
        /^end\s+(the\s+)?interview[.?!]?$/i,
        /^stop\s+(the\s+)?interview[.?!]?$/i,
        /^finish\s+(the\s+)?interview[.?!]?$/i,
        /^exit\s+(the\s+)?interview[.?!]?$/i,
        /^(i\s+want\s+to|i'?d\s+like\s+to|let'?s)\s+(end|stop|finish)\s+(the\s+)?interview[.?!]?$/i,
    ],

    // ── CONTINUE (resume after pause) ─────────────────────────────────────────
    CONTINUE_REQUEST: [
        /^(can\s+(you|u)\s+(please\s+)?continue)[.?!]?$/i,
        /^(please\s+)?continue[.?!]?$/i,
        /^(go\s+on|go\s+ahead)[.?!]?$/i,
        /^(resume|let'?s\s+continue|let'?s\s+go)[.?!]?$/i,
        /^(yes\s+please|yes\s+continue|yes\s+go\s+ahead)[.?!]?$/i,
        /^(i'?m\s+ready|ready)[.?!]?$/i,
    ]
};

function detectCommandLocally(text) {
    const t = text.trim();
    for (const [intent, patterns] of Object.entries(COMMAND_PATTERNS)) {
        for (const pattern of patterns) {
            if (pattern.test(t)) {
                console.log(`[Local intent] ${intent} matched: "${t}"`);
                return intent;
            }
        }
    }
    return null;
}

// ── Sentence completeness helper ──────────────────────────────────────────────
function looksComplete(text) {
    const t = text.trim();
    if (!t) return false;
    if (/[.?!]$/.test(t)) return true;
    // Trailing words that strongly signal the candidate is mid-thought
    const dangling = /\b(and|but|so|because|however|also|or|if|then|that|which|who|when|where|as|with|for|to|the|a|an|of|in|on|is|are|was|were|i|we|it|this|like|just|actually|basically|essentially|furthermore|additionally|moreover|therefore|although|though|while|since|unless|until|after|before|during|about|into|from|by|at|not|um|uh)$/i;
    return !dangling.test(t);
}

function wordCount(text) {
    return text.trim().split(/\s+/).filter(Boolean).length;
}

const CMD_SILENCE_MS      = 1500;  // fast window — commands are short
const ANSWER_SILENCE_MS   = 4000;  // ISSUE 3 FIX: was 2800ms — increased to 4s so candidates aren't rushed
const NUDGE_SILENCE_MS    = 6000;  // ISSUE 3 FIX: was 3500ms — increased to 6s after nudge
const MIN_ANSWER_WORDS    = 20;    // below this we assume mid-thought

async function startListening() {
    try {
        // Fresh recognizer every time — a stopped SDK recognizer cannot be restarted
        if (appState.recognizer) {
            try { appState.recognizer.close(); } catch (_) {}
            appState.recognizer = null;
        }

        await loadConfig();
        const speechConfig = SpeechSDK.SpeechConfig.fromAuthorizationToken(
            appState.speechToken, appState.speechRegion
        );
        speechConfig.speechRecognitionLanguage = 'en-US';
        speechConfig.enableDictation();
        // Azure segments every ~1.2s of silence — our own logic decides when to stop
        speechConfig.setProperty(
            SpeechSDK.PropertyId.Speech_SegmentationSilenceTimeoutMs, '1200'
        );

        const audioConfig = SpeechSDK.AudioConfig.fromDefaultMicrophoneInput();
        appState.recognizer = new SpeechSDK.SpeechRecognizer(speechConfig, audioConfig);

        appState.isListening = true;
        appState.transcript = '';
        appState.interimTranscript = '';
        renderApp();

        return new Promise((resolve) => {
            let finalText        = '';
            let lastSpeechTime   = Date.now();
            let silenceCheckInterval = null;
            let nudgeGiven       = false;
            let currentSilenceMs = ANSWER_SILENCE_MS;
            let stopped          = false;  // guard against double-stop

            // ── Stop cleanly and hand off to processResponse ──────────────────
            function stopAndProcess(text) {
                if (stopped) return;
                stopped = true;
                if (silenceCheckInterval) clearInterval(silenceCheckInterval);
                appState.isListening = false;
                appState.interimTranscript = '';
                renderApp();
                const rec = appState.recognizer;
                appState.recognizer = null;
                rec.stopContinuousRecognitionAsync(
                    () => { try { rec.close(); } catch (_) {} if (text.trim()) processResponse(text); resolve(); },
                    () => { try { rec.close(); } catch (_) {} if (text.trim()) processResponse(text); resolve(); }
                );
            }

            // ── Final segment (Azure confirmed a complete utterance) ───────────
            appState.recognizer.recognized = (s, e) => {
                if (e.result.reason === SpeechSDK.ResultReason.RecognizedSpeech && e.result.text) {
                    finalText += (finalText ? ' ' : '') + e.result.text;
                    appState.transcript = finalText;
                    appState.accumulatedTranscript = finalText;
                    lastSpeechTime = Date.now();
                    renderApp();
                }
            };

            // ── Interim — live text while the candidate is still speaking ──────
            appState.recognizer.recognizing = (s, e) => {
                if (e.result.reason === SpeechSDK.ResultReason.RecognizingSpeech) {
                    appState.interimTranscript = finalText + (finalText ? ' ' : '') + e.result.text;
                    lastSpeechTime = Date.now();  // actively speaking — reset silence clock
                    renderApp();
                }
            };

            appState.recognizer.canceled = (s, e) => {
                console.log('Recognition canceled:', e.reason);
                stopAndProcess(finalText);
            };

            // ── Start ─────────────────────────────────────────────────────────
            appState.recognizer.startContinuousRecognitionAsync(
                () => {
                    silenceCheckInterval = setInterval(async () => {
                        if (stopped) { clearInterval(silenceCheckInterval); return; }

                        const silentFor = Date.now() - lastSpeechTime;
                        const text      = finalText.trim();
                        if (!text) return;

                        // ── TRACK 1: Command detection (fast path) ────────────
                        // After CMD_SILENCE_MS (1.5s) check for voice commands.
                        // Commands are naturally short so we don't need 20 words.
                        if (silentFor >= CMD_SILENCE_MS) {
                            const localIntent = detectCommandLocally(text);
                            if (localIntent) {
                                console.log(`[Command detected] ${localIntent} — stopping immediately`);
                                clearInterval(silenceCheckInterval);
                                stopAndProcess(text);
                                return;
                            }
                        }

                        // ── TRACK 2: Answer detection (smart path) ────────────
                        if (silentFor < currentSilenceMs) return;

                        const words    = wordCount(text);
                        const complete = looksComplete(text);

                        // Too few words — candidate is mid-thought, keep waiting
                        if (words < MIN_ANSWER_WORDS) {
                            // Extend once, not repeatedly
                            if (currentSilenceMs === ANSWER_SILENCE_MS) {
                                currentSilenceMs = NUDGE_SILENCE_MS;
                                lastSpeechTime = Date.now();
                            } else {
                                // Already extended and still short — accept and move on
                                clearInterval(silenceCheckInterval);
                                stopAndProcess(text);
                            }
                            return;
                        }

                        // Enough words + complete sentence → done
                        if (complete) {
                            clearInterval(silenceCheckInterval);
                            stopAndProcess(text);
                            return;
                        }

                        // Enough words but mid-sentence → one gentle nudge
                        if (!nudgeGiven) {
                            nudgeGiven = true;
                            currentSilenceMs = NUDGE_SILENCE_MS;
                            lastSpeechTime = Date.now();
                            // Nudge plays while recognition continues — no interruption
                            speakText('Please go ahead, I am still listening.').then(() => {
                                lastSpeechTime = Date.now();
                            });
                            return;
                        }

                        // Nudge given, window extended, still going — accept as-is
                        clearInterval(silenceCheckInterval);
                        stopAndProcess(text);

                    }, 250);
                },
                (error) => {
                    console.error('Recognition start error:', error);
                    appState.isListening = false;
                    appState.recognizer  = null;
                    renderApp();
                    resolve();
                }
            );
        });
    } catch (error) {
        console.error('Listening error:', error);
        appState.isListening = false;
        appState.recognizer  = null;
        // FIX 5: Show a clear human-readable error instead of silent "WAITING..."
        if (error.name === 'NotAllowedError' || String(error).includes('Permission')) {
            appState.error = '⚠️ Microphone access denied. Please click the microphone icon in your browser address bar, allow access, then refresh the page.';
        } else if (error.name === 'NotFoundError') {
            appState.error = '⚠️ No microphone detected. Please connect a microphone and refresh the page.';
        } else {
            appState.error = `⚠️ Could not start recording: ${error.message}. Please refresh and try again.`;
        }
        renderApp();
        return Promise.resolve();
    }
}

function isDoneConfirmation(text) {
    const t = text.toLowerCase().trim();
    const yes = ['yes', 'yeah', 'yep', 'yup', 'done', 'i am done', "i'm done", 'finished', "that's it", 'that is it', 'correct', 'sure', 'absolutely', "i'm finished"];
    const no = ['no', 'nope', 'not yet', 'not done', "i'm not done", 'i am not done', 'continue', 'more', 'wait', 'hold on', 'let me continue', 'i want to add'];
    if (yes.some(p => t === p || t.startsWith(p))) return 'yes';
    if (no.some(p => t === p || t.startsWith(p))) return 'no';
    return null;
}

// FIX 6: Instant visual banner when a command is recognised — appears
// immediately while TTS and network calls are loading, preventing double-triggers
function showCommandFeedback(message) {
    let banner = document.getElementById('cmdFeedbackBanner');
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'cmdFeedbackBanner';
        banner.style.cssText = [
            'position:fixed', 'bottom:32px', 'left:50%',
            'transform:translateX(-50%)',
            'background:rgba(30,27,75,0.92)', 'color:#c7d2fe',
            'padding:10px 28px', 'border-radius:999px',
            'font-size:14px', 'font-weight:600',
            'z-index:99999', 'pointer-events:none',
            'box-shadow:0 4px 24px rgba(0,0,0,0.3)',
            'transition:opacity 0.3s ease'
        ].join(';');
        document.body.appendChild(banner);
    }
    banner.textContent = message;
    banner.style.opacity = '1';
    clearTimeout(banner._t);
    banner._t = setTimeout(() => { banner.style.opacity = '0'; }, 2500);
}

function showResumeBanner() {
    // Remove any existing banner first
    const existing = document.getElementById('resumeSessionBanner');
    if (existing) existing.remove();

    const qTotal   = appState.questions.length;
    const qCurrent = appState.currentIndex + 1;
    const answered = appState.history.length;

    const banner = document.createElement('div');
    banner.id = 'resumeSessionBanner';
    banner.style.cssText = [
        'position:fixed', 'top:20px', 'left:50%',
        'transform:translateX(-50%)',
        'background:#1C2B3A',
        'border:1.5px solid rgba(247,148,29,0.45)',
        'border-radius:16px',
        'padding:16px 20px',
        'z-index:99999',
        'box-shadow:0 8px 32px rgba(0,0,0,0.35)',
        'display:flex', 'align-items:center', 'gap:16px',
        'max-width:560px', 'width:90%',
        'animation:slideDown 0.35s ease'
    ].join(';');

    banner.innerHTML = `
        <style>
            @keyframes slideDown {
                from { opacity:0; transform:translateX(-50%) translateY(-16px); }
                to   { opacity:1; transform:translateX(-50%) translateY(0); }
            }
        </style>
        <div style="width:38px;height:38px;border-radius:10px;background:rgba(247,148,29,0.15);border:1.5px solid rgba(247,148,29,0.4);display:flex;align-items:center;justify-content:center;flex-shrink:0">
            <i class="fas fa-rotate-right" style="color:#F7941D;font-size:15px"></i>
        </div>
        <div style="flex:1;min-width:0">
            <p style="font-size:14px;font-weight:700;color:#fff;margin-bottom:3px">Session Restored</p>
            <p style="font-size:12px;color:rgba(255,255,255,0.55);line-height:1.4">
                Resuming at Question ${qCurrent} of ${qTotal}
                ${answered > 0 ? `· ${answered} answer${answered > 1 ? 's' : ''} already recorded` : ''}
            </p>
        </div>
        <div style="display:flex;gap:8px;flex-shrink:0">
            <button onclick="dismissResumeBanner()"
                style="padding:8px 14px;border-radius:9px;border:1.5px solid rgba(255,255,255,0.15);background:transparent;color:rgba(255,255,255,0.7);font-size:12px;font-weight:600;cursor:pointer;transition:all .15s"
                onmouseover="this.style.background='rgba(255,255,255,0.08)'"
                onmouseout="this.style.background='transparent'">
                Continue
            </button>
            <button onclick="endRestoredSession()"
                style="padding:8px 14px;border-radius:9px;border:1.5px solid rgba(220,38,38,0.5);background:rgba(220,38,38,0.12);color:#fca5a5;font-size:12px;font-weight:600;cursor:pointer;transition:all .15s"
                onmouseover="this.style.background='rgba(220,38,38,0.25)';this.style.borderColor='rgba(220,38,38,0.8)'"
                onmouseout="this.style.background='rgba(220,38,38,0.12)';this.style.borderColor='rgba(220,38,38,0.5)'">
                <i class="fas fa-stop-circle" style="margin-right:5px"></i>End Session
            </button>
        </div>
    `;

    document.body.appendChild(banner);

    // Auto-dismiss after 12 seconds if the candidate does nothing
    banner._t = setTimeout(() => dismissResumeBanner(), 12000);
}

function dismissResumeBanner() {
    const banner = document.getElementById('resumeSessionBanner');
    if (!banner) return;
    clearTimeout(banner._t);
    banner.style.transition = 'opacity 0.3s ease, transform 0.3s ease';
    banner.style.opacity = '0';
    banner.style.transform = 'translateX(-50%) translateY(-10px)';
    setTimeout(() => banner.remove(), 300);
}

async function endRestoredSession() {
    dismissResumeBanner();

    // Stop any active recognition or TTS immediately
    if (appState.recognizer) {
        try {
            const rec = appState.recognizer;
            appState.recognizer = null;
            rec.stopContinuousRecognitionAsync(
                () => { try { rec.close(); } catch (_) {} },
                () => { try { rec.close(); } catch (_) {} }
            );
        } catch (_) {}
    }
    stopSpeaking();
    appState.isListening = false;

    // If answers already exist, generate a partial report;
    // otherwise just return to the setup screen.
    if (appState.history.length === 0) {
        localStorage.removeItem('interviewState');
        appState.status = 'IDLE';
        saveState();
        renderApp();
        return;
    }

    appState.isSpeaking = true;
    renderApp();
    await speakText('Ending the session. Let me compile your evaluation based on the questions answered so far.');
    appState.isSpeaking = false;
    appState.interviewEndTime = Date.now();
    appState.status = 'EVALUATING';
    saveState();
    renderApp();

    try {
        const res = await fetch('/api/generate-report', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                history:        appState.history,
                jd:             appState.jd,
                candidate_name: appState.candidateName || 'Anonymous',
                jd_title:       appState.jdTitle       || 'General Position',
                hr_name:        appState.hrName         || 'Unknown',
                years:          appState.years          || 0,
                question_type:  appState.questionType   || 'Technical'
            })
        });
        appState.report = await res.json();
    } catch (_) {
        appState.report = {};
    }

    appState.status = 'COMPLETED';
    saveState();
    renderApp();
}

// ── Shared helpers ────────────────────────────────────────────────────────────
function clearTranscript() {
    appState.transcript            = '';
    appState.interimTranscript     = '';
    appState.accumulatedTranscript = '';
}

async function speakAndListen(text) {
    appState.isSpeaking = true;
    renderApp();
    await speakText(text);
    appState.isSpeaking = false;
    clearTranscript();
    renderApp();
    await startListening();
}

async function speakThenDo(text, callback) {
    appState.isSpeaking = true;
    renderApp();
    await speakText(text);
    appState.isSpeaking = false;
    renderApp();
    if (callback) await callback();
}

async function processResponse(response) {
    if (!response.trim()) return;
    // Guard: if the candidate paused mid-recognition, a final result may still
    // fire from the Azure SDK after stopContinuousRecognitionAsync returns.
    // Ignore it — the resume path re-speaks the question and restarts listening.
    if (appState.isPaused) {
        console.log('[processResponse] Ignoring result received while paused:', response);
        return;
    }
    console.log('[processResponse]', response);

    // Local patterns first (no network round-trip)
    let intent = detectCommandLocally(response);

    // Backend fallback for anything not matched locally
    if (!intent) {
        try {
            const res = await fetch('/api/detect-intent', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ transcript: response })
            });
            const data = await res.json();
            intent = data.intent;
        } catch (_) {
            intent = 'ANSWER';
        }
    }

    console.log('[Intent]', intent);

    // FIX 6b: Show instant banner so candidate knows command was heard
    const _cmdLabels = {
        SKIP_REQUEST:            '⏭  Skipping this question...',
        REPEAT_REQUEST:          '🔁  Repeating the question...',
        REPHRASE_REQUEST:        '🔄  Rephrasing the question...',
        SIMPLIFY_REQUEST:        '✏️  Simplifying the question...',
        CLARIFICATION:           '💬  Answering your clarification...',
        CHANGE_QUESTION_REQUEST: '🔀  Getting a different question...',
        END_INTERVIEW:           '✅  Ending the interview...',
        CONTINUE_REQUEST:        '▶️  Resuming...',
    };
    if (_cmdLabels[intent]) showCommandFeedback(_cmdLabels[intent]);

    // ── SKIP ─────────────────────────────────────────────────────────────────
    if (intent === 'SKIP_REQUEST') {
        const isLastQ = appState.currentIndex >= appState.questions.length - 1;
        await speakThenDo(
            isLastQ
                ? "No worries at all. That was the last question."
                : "No worries at all. Let's move ahead to the next question.",
            () => moveToNextQuestion('Skipped by candidate')
        );
        return;
    }

    // ── CONTINUE (resume after pause) ────────────────────────────────────────
    if (intent === 'CONTINUE_REQUEST') {
        await handleResume();
        return;
    }

    // ── REPEAT ───────────────────────────────────────────────────────────────
    if (intent === 'REPEAT_REQUEST') {
        await speakAndListen(
            `Of course! Here is the question again. ${appState.lastQuestion}`
        );
        return;
    }

    // ── REPHRASE ─────────────────────────────────────────────────────────────
    if (intent === 'REPHRASE_REQUEST') {
        appState.rephraseCount++;
        if (appState.rephraseCount <= 2) {
            try {
                const res = await fetch('/api/rephrase-question', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ question: appState.lastQuestion })
                });
                const { question } = await res.json();
                appState.lastQuestion = question;
                await speakAndListen(`Sure! Let me put that differently. ${question}`);
            } catch (_) {
                await speakAndListen(`Here is the question again. ${appState.lastQuestion}`);
            }
        } else {
            await speakAndListen(
                `I have rephrased this a couple of times already. ${appState.lastQuestion} Please give it your best shot.`
            );
        }
        return;
    }

    // ── SIMPLIFY ─────────────────────────────────────────────────────────────
    if (intent === 'SIMPLIFY_REQUEST') {
        appState.rephraseCount++;
        if (appState.rephraseCount <= 2) {
            try {
                const res = await fetch('/api/simplify-question', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ question: appState.lastQuestion })
                });
                const { question } = await res.json();
                appState.lastQuestion = question;
                await speakAndListen(`Absolutely, here is a simpler version. ${question}`);
            } catch (_) {
                await speakAndListen(`Let me try to explain it more simply. ${appState.lastQuestion}`);
            }
        } else {
            await speakAndListen(
                `I have simplified this as much as I can. ${appState.lastQuestion} Just do your best.`
            );
        }
        return;
    }

    // ── CLARIFICATION ────────────────────────────────────────────────────────
    if (intent === 'CLARIFICATION') {
        appState.clarificationCount++;
        if (appState.clarificationCount <= 2) {
            try {
                const res = await fetch('/api/clarification-answer', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ question: appState.lastQuestion, clarification: response })
                });
                const { answer } = await res.json();
                await speakAndListen(`Good question. ${answer} Please go ahead with your answer.`);
            } catch (_) {
                await speakAndListen(`${appState.lastQuestion} Please go ahead.`);
            }
        } else {
            await speakAndListen(`Please give it your best attempt.`);
        }
        return;
    }

    // ── CHANGE QUESTION ──────────────────────────────────────────────────────
    if (intent === 'CHANGE_QUESTION_REQUEST') {
        const currentQ    = appState.questions[appState.currentIndex];
        const changeState = appState.questionChangeHistory.get(currentQ.id);

        if (changeState && changeState.changeCount < 1) {
            changeState.changeCount++;
            try {
                const res = await fetch('/api/alternative-question', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        jd: appState.jd, original: currentQ.question,
                        difficulty: currentQ.difficulty, topic: currentQ.topic,
                        cluster: currentQ.topicCluster, questionType: appState.questionType,
                        id: currentQ.id, tier: currentQ.tier, category: currentQ.category
                    })
                });
                const newQ = await res.json();
                appState.questions[appState.currentIndex] = newQ;
                appState.lastQuestion     = newQ.question;
                appState.isCodingQuestion = newQ.category === 'coding' || newQ.category === 'programming';
                clearTranscript();
                const msg = newQ.category === 'programming'
                    ? `Sure! Here is a different coding question. ${newQ.question} Use the code editor below.`
                    : `Of course! Here is a different question. ${newQ.question}`;
                if (!appState.isCodingQuestion) {
                    await speakAndListen(msg);
                } else {
                    await speakThenDo(msg);
                    renderApp();
                }
            } catch (_) {
                await speakThenDo(
                    appState.currentIndex >= appState.questions.length - 1
                        ? `Sorry, I could not get a different question. That was the last question anyway.`
                        : `Sorry, I could not get a different question. Moving to the next one.`,
                    () => moveToNextQuestion()
                );
            }
        } else {
            await speakThenDo(
                appState.currentIndex >= appState.questions.length - 1
                    ? `You have already changed this question. That was the last question anyway.`
                    : `You have already changed this question once. Let me move us to the next one.`,
                () => moveToNextQuestion()
            );
        }
        return;
    }

    // ── END INTERVIEW ────────────────────────────────────────────────────────
    if (intent === 'END_INTERVIEW') {
        stopSpeaking();   // cut off any currently playing TTS immediately
        appState.isSpeaking = true; renderApp();
        await speakText('Understood. Thank you for your time today. Let me compile your evaluation now.');
        appState.isSpeaking = false;
        appState.interviewEndTime = Date.now();
        appState.status = 'EVALUATING';
        saveState(); renderApp();
        try {
            const res = await fetch('/api/generate-report', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    history: appState.history, jd: appState.jd,
                    candidate_name: appState.candidateName || 'Anonymous',
                    jd_title: appState.jdTitle || 'General Position',
                    hr_name: appState.hrName || 'Unknown',
                    years: appState.years || 0,
                    question_type: appState.questionType || 'Technical'
                })
            });
            appState.report = await res.json();
        } catch (_) { appState.report = {}; }
        appState.status = 'COMPLETED';
        saveState(); renderApp();
        return;
    }

    // ── ANSWER (default) ─────────────────────────────────────────────────────
    // Smart silence detection already confirmed the candidate is done speaking.
    appState.accumulatedTranscript = response;
    await handleAnswer(response);
}


async function handleAnswer(answer) {
    const currentQuestion = appState.questions[appState.currentIndex];
    // Capture the index and status NOW — before any await — so we can detect
    // if End Session was clicked while the evaluation was in flight.
    const capturedIndex  = appState.currentIndex;
    const capturedStatus = appState.status;

    // FIX 5 (frontend guard): Reject blank or whitespace-only answers.
    // The smart silence detection catches most cases, but this is a safety net
    // for edge cases where an empty string somehow reaches this function.
    const cleaned = (answer || '').trim();
    if (!cleaned || cleaned.length < 5) {
        console.warn('[handleAnswer] Empty answer received — skipping evaluation');
        await moveToNextQuestion('No answer provided');
        return;
    }

    // Only speak the transitional phrase if this is NOT the last question.
    // Launch evaluation fetch IMMEDIATELY — don't wait for TTS to finish.
    // The acknowledgement phrase takes ~3s to play; evaluation runs behind it.
    // Both complete in parallel, saving 3-4s per question.
    const isLastQuestion = appState.currentIndex >= appState.questions.length - 1;

    const evalPromise = fetch('/api/evaluate-response', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: currentQuestion.question, answer: cleaned, jd: appState.jd })
    });

    if (!isLastQuestion) {
        appState.isSpeaking = true;
        renderApp();
        await speakText('Thank you. Let me note that down.');
        appState.isSpeaking = false;
        renderApp();
    }

    appState.isEvaluating = true;
    renderApp();

    let evaluation = { score: 0, feedback: 'Evaluation unavailable', skipped: false };
    try {
        const evalResponse = await evalPromise;
        if (evalResponse.ok) {
            evaluation = await evalResponse.json();
        } else {
            console.error('[handleAnswer] evaluate-response returned', evalResponse.status);
        }
    } catch (err) {
        console.error('[handleAnswer] evaluation fetch failed:', err);
    }

    appState.isEvaluating = false;
    renderApp();

    // FIX: Guard against End Session being clicked while the evaluation
    // was in flight. If the interview is no longer active or the user has
    // moved on, discard this result silently.
    if (appState.status !== capturedStatus || appState.currentIndex !== capturedIndex) {
        console.warn('[handleAnswer] State changed during evaluation — discarding stale result.');
        return;
    }

    appState.history.push({
        question: currentQuestion.question,
        answer:   cleaned,
        evaluation
    });
    saveState();

    await moveToNextQuestion();
}

async function moveToNextQuestion(skipAnswer) {
    if (skipAnswer) {
        const currentQuestion = appState.questions[appState.currentIndex];
        appState.history.push({
            question: currentQuestion.question,
            answer: skipAnswer,
            evaluation: { score: 0, feedback: 'Question skipped' }
        });
        saveState();
    }
    
    if (appState.currentIndex < appState.questions.length - 1) {
        appState.currentIndex++;
        appState.transcript = '';
        appState.codeInput = '';
        appState.accumulatedTranscript = '';
        saveState();
        await startInterviewCycle();
    } else {
        // Graceful interview ending
        appState.isSpeaking = true;
        renderApp();
        await speakText('Thank you for completing the interview. Those were all the questions I had for you today. We appreciate your time and effort. Our team will review your responses and get back to you soon. Have a great day!');
        appState.isSpeaking = false;
        appState.interviewEndTime = Date.now();
        
        appState.status = 'EVALUATING';
        saveState();
        renderApp();
        
        const reportResponse = await fetch('/api/generate-report', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ 
                history: appState.history, 
                jd: appState.jd,
                candidate_name: appState.candidateName || 'Anonymous',
                jd_title: appState.jdTitle || 'General Position',
                hr_name: appState.hrName || 'Unknown',
                years: appState.years || 0,
                question_type: appState.questionType || 'Technical'
            })
        });
        // FIX: wrap in try/catch — a network failure previously left the UI
        // frozen on the EVALUATING spinner with no way for the candidate to recover.
        try {
            if (reportResponse.ok) {
                appState.report = await reportResponse.json();
            } else {
                console.error('[moveToNextQuestion] generate-report returned', reportResponse.status);
                appState.report = {};
            }
        } catch (err) {
            console.error('[moveToNextQuestion] report fetch failed:', err);
            appState.report = {};
        }
        
        appState.status = 'COMPLETED';
        saveState();
        renderApp();
    }
}

async function handleCodeSubmit() {
    const codeInput = document.getElementById('codeInput').value;
    if (!codeInput.trim()) {
        alert('Please write some code before submitting.');
        return;
    }
    
    appState.codeInput = codeInput;
    
    appState.isSpeaking = true;
    renderApp();
    await speakText('Thank you for submitting your code. Let me evaluate your solution.');
    appState.isSpeaking = false;
    renderApp();
    
    await handleAnswer(`[Code submitted in ${appState.selectedLanguage}]\n${codeInput}`);
}

function handleLanguageChange() {
    const select = document.getElementById('languageSelect');
    appState.selectedLanguage = select.value;
}

async function handleRunCode() {
    const codeInput = document.getElementById('codeInput');
    if (!codeInput || !codeInput.value.trim()) return;
    
    appState.isExecuting = true;
    appState.codeOutput = '';
    renderApp();
    
    try {
        const response = await fetch('/api/execute-code', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                code: codeInput.value,
                language: appState.selectedLanguage
            })
        });
        
        const result = await response.json();
        
        if (result.success) {
            appState.codeOutput = result.output || 'No output';
        } else {
            appState.codeOutput = `Error: ${result.error || 'Execution failed'}`;
        }
    } catch (error) {
        appState.codeOutput = `Error: ${error.message}`;
    } finally {
        appState.isExecuting = false;
        renderApp();
    }
}

async function handlePause() {
    // Stop any playing TTS immediately
    stopSpeaking();

    // Stop mic if currently listening
    if (appState.recognizer) {
        try {
            const rec = appState.recognizer;
            appState.recognizer = null;
            rec.stopContinuousRecognitionAsync(
                () => { try { rec.close(); } catch (_) {} },
                () => { try { rec.close(); } catch (_) {} }
            );
        } catch (_) {}
    }

    appState.isListening = false;
    appState.isSpeaking  = false;
    appState.isPaused    = true;
    renderApp();
}

async function handleResume() {
    appState.isPaused = false;
    clearTranscript();

    const q = appState.questions[appState.currentIndex];
    if (!q || !q.question) {
        renderApp();
        return;
    }

    appState.isCodingQuestion = q.category === 'coding' || q.category === 'programming';
    appState.lastQuestion     = q.question;
    appState.isSpeaking       = true;
    renderApp();

    await speakText('Resuming now. Here is the question again. ' + q.question);

    appState.isSpeaking = false;
    renderApp();

    if (!appState.isCodingQuestion) {
        await startListening();
    }
}

async function handleRetryListening() {
    appState.transcript = '';
    appState.interimTranscript = '';
    await startListening();
}

function handleBackToSetup() {
    if (confirm('Are you sure you want to go back? Your current interview progress will be lost.')) {
        // FIX 4: Stop AND close the recognizer so the mic light turns off
        // and the resource is freed for the next interview session.
        if (appState.recognizer) {
            try {
                const rec = appState.recognizer;
                appState.recognizer = null;
                rec.stopContinuousRecognitionAsync(
                    () => { try { rec.close(); } catch (_) {} },
                    () => { try { rec.close(); } catch (_) {} }
                );
            } catch (e) {}
        }
        
        // Stop any playing TTS audio immediately
        stopSpeaking();
        
        localStorage.removeItem('interviewState');
        appState = makeDefaultState(true);
        renderApp();
    }
}

function renderReport() {
    const mainContent = document.getElementById('mainContent');
    const relevance = appState.report.relevanceScore || {};
    const total = relevance.total || 0;
    const breakdown = relevance.breakdown || {};
    const recommendation = relevance.recommendation || {};
    
    // Calculate interview duration
    let durationText = 'N/A';
    if (appState.interviewStartTime && appState.interviewEndTime) {
        const durationMs = appState.interviewEndTime - appState.interviewStartTime;
        const minutes = Math.floor(durationMs / 60000);
        const seconds = Math.floor((durationMs % 60000) / 1000);
        durationText = `${minutes}m ${seconds}s`;
    }
    
    const categoryColors = {
        'HIRE': { bg: 'bg-[#22c55e]', text: 'text-green-600', border: 'border-green-500', light: 'bg-green-50' },
        'CONSIDER': { bg: 'bg-yellow-500', text: 'text-yellow-600', border: 'border-yellow-500', light: 'bg-yellow-50' },
        'REJECT': { bg: 'bg-red-500', text: 'text-red-600', border: 'border-red-500', light: 'bg-red-50' }
    };
    const colors = categoryColors[recommendation.category] || categoryColors['CONSIDER'];
    
    mainContent.innerHTML = `
        <div class="max-w-5xl w-full space-y-8 pb-20">
            <div id="reportContent">
                <div class="bg-white rounded-3xl shadow-xl border border-slate-200 overflow-hidden">
                    <div class="bg-[#2D3E50] p-8 text-white flex flex-col md:flex-row items-center justify-between gap-6">
                        <div>
                            <h2 class="text-3xl font-bold mb-2">Interview Outcome</h2>
                            <p class="text-slate-400">Comprehensive AI Evaluation for ${esc(appState.candidateName || 'Candidate')}</p>
                            <p class="text-slate-500 text-sm mt-1"><i class="fas fa-clock"></i> Duration: ${durationText}</p>
                        </div>
                        <div class="flex items-center gap-6">
                            <div class="text-center">
                                <p class="text-xs uppercase text-slate-400 mb-1">Relevance Score</p>
                                <p class="text-5xl font-black text-green-400">${total}<span class="text-xl text-slate-600">/100</span></p>
                            </div>
                            <div class="px-6 py-3 rounded-2xl font-bold text-lg ${
                                recommendation.category === 'HIRE'      ? 'bg-[#22c55e]/20 text-green-400 border border-green-500/50' :
                                recommendation.category === 'CONSIDER'  ? 'bg-yellow-500/20 text-yellow-400 border border-yellow-500/50' :
                                'bg-red-500/20 text-red-400 border border-red-500/50'
                            }">
                                ${recommendation.category || 'N/A'}
                            </div>
                        </div>
                    </div>
                    
                    <!-- Hiring Recommendation Section -->
                    <div class="${colors.light} p-6 border-b-4 ${colors.border}">
                        <div class="flex items-center justify-between mb-4">
                            <h3 class="text-2xl font-bold ${colors.text} flex items-center gap-3">
                                <div class="w-12 h-12 ${colors.bg} rounded-full flex items-center justify-center text-white">
                                    <i class="fas ${recommendation.category === 'HIRE' ? 'fa-check-circle' : recommendation.category === 'CONSIDER' ? 'fa-clock' : 'fa-times-circle'}"></i>
                                </div>
                                ${recommendation.category || 'N/A'}
                            </h3>
                            <span class="px-4 py-2 ${colors.bg} text-white rounded-full text-sm font-bold">
                                ${recommendation.confidence || 'Medium'} Confidence
                            </span>
                        </div>
                        <p class="${colors.text} text-lg leading-relaxed mb-3">${recommendation.reasoning || 'No reasoning available.'}</p>
                        <div class="flex items-center gap-4 text-sm ${colors.text}">
                            <span><i class="fas fa-info-circle"></i> Thresholds:</span>
                            <span class="font-mono">HIRE ≥ ${recommendation.thresholds?.HIRE || 80}</span>
                            <span class="font-mono">CONSIDER ≥ ${recommendation.thresholds?.CONSIDER || 60}</span>
                            <span class="font-mono">REJECT &lt; ${recommendation.thresholds?.CONSIDER || 60}</span>
                        </div>
                    </div>
                    
                    <div class="bg-[#FFF8F0] p-6 border-b border-[#E8ECF0]">
                        <h4 class="font-bold text-slate-800 mb-4 flex items-center gap-2">
                            <i class="fas fa-chart-pie text-[#F7941D]"></i> Relevance Score Breakdown
                        </h4>
                        <div class="grid grid-cols-3 gap-4">
                            <div class="bg-white p-4 rounded-xl shadow-sm border border-[#FFE8CC]">
                                <p class="text-xs text-slate-500 mb-1">Interview Performance (50%)</p>
                                <p class="text-2xl font-bold text-[#F7941D]">${breakdown.interviewPerformance || 0}</p>
                                <div class="w-full bg-slate-200 rounded-full h-2 mt-2">
                                    <div class="bg-[#F7941D] h-2 rounded-full" style="width: ${breakdown.interviewPerformance || 0}%"></div>
                                </div>
                            </div>
                            <div class="bg-white p-4 rounded-xl shadow-sm border border-blue-100">
                                <p class="text-xs text-slate-500 mb-1">JD Match (30%)</p>
                                <p class="text-2xl font-bold text-blue-600">${breakdown.jdMatch || 0}</p>
                                <div class="w-full bg-slate-200 rounded-full h-2 mt-2">
                                    <div class="bg-blue-600 h-2 rounded-full" style="width: ${breakdown.jdMatch || 0}%"></div>
                                </div>
                            </div>
                            <div class="bg-white p-4 rounded-xl shadow-sm border border-green-100">
                                <p class="text-xs text-slate-500 mb-1">Skill Gap Score (20%)</p>
                                <p class="text-2xl font-bold text-green-600">${breakdown.skillGap || 0}</p>
                                <div class="w-full bg-slate-200 rounded-full h-2 mt-2">
                                    <div class="bg-green-600 h-2 rounded-full" style="width: ${breakdown.skillGap || 0}%"></div>
                                </div>
                            </div>
                        </div>
                        <p class="text-xs text-slate-500 mt-4 italic">Formula: (Interview × 0.5) + (JD Match × 0.3) + (Skill Gap × 0.2) = ${total}/100</p>
                    </div>
                    
                    <div class="p-8 grid md:grid-cols-2 gap-8">
                        <div class="space-y-6">
                            <div>
                                <h4 class="font-bold text-slate-800 flex items-center gap-2 mb-3">
                                    <i class="fas fa-align-left text-[#F7941D]"></i> Summary
                                </h4>
                                <p class="text-slate-600 leading-relaxed text-lg bg-slate-50 p-4 rounded-xl">${esc(appState.report.summary)}</p>
                            </div>
                            
                            <div class="grid grid-cols-2 gap-4">
                                <div class="bg-green-50 p-4 rounded-2xl border border-green-100">
                                    <h5 class="font-bold text-green-800 mb-2 flex items-center gap-2">
                                        <i class="fas fa-plus-circle"></i> Key Strengths
                                    </h5>
                                    <ul class="text-sm text-green-700 space-y-1 list-disc list-inside">
                                        ${appState.report.strengths.map(s => `<li>${esc(s)}</li>`).join('')}
                                    </ul>
                                </div>
                                <div class="bg-red-50 p-4 rounded-2xl border border-red-100">
                                    <h5 class="font-bold text-red-800 mb-2 flex items-center gap-2">
                                        <i class="fas fa-minus-circle"></i> Areas to Improve
                                    </h5>
                                    <ul class="text-sm text-red-700 space-y-1 list-disc list-inside">
                                        ${appState.report.weaknesses.map(w => `<li>${esc(w)}</li>`).join('')}
                                    </ul>
                                </div>
                            </div>
                        </div>
                        
                        <div class="bg-slate-50 rounded-2xl p-6 border border-slate-200">
                            <h4 class="font-bold text-slate-800 mb-4 flex items-center gap-2">
                                <i class="fas fa-list-check text-[#F7941D]"></i> Question-by-Question Breakdown
                            </h4>
                            <div class="space-y-4 overflow-y-auto pr-2" style="max-height: none;">
                                ${appState.history.map((turn, i) => {
                                    const breakdown = turn.evaluation?.scoreBreakdown || {};
                                    const params = breakdown.parameters || {};
                                    return `
                                    <div class="bg-white p-4 rounded-xl border border-slate-200 shadow-sm">
                                        <div class="flex justify-between items-start gap-2 mb-2">
                                            <span class="text-xs font-bold text-[#F7941D] bg-[#FFF8F0] px-2 py-1 rounded">Q${i+1}</span>
                                            <span class="text-xs font-bold text-slate-400">Score: ${turn.evaluation?.score || 0}/10</span>
                                        </div>
                                        <p class="text-sm font-semibold text-slate-800 mb-2 line-clamp-2">${esc(turn.question)}</p>
                                        <p class="text-xs text-slate-500 italic mb-2">"${esc(turn.answer)}"</p>
                                        ${Object.keys(params).length > 0 ? `
                                            <div class="grid grid-cols-2 gap-1 mb-2 text-xs">
                                                ${Object.entries(params).map(([key, val]) => `
                                                    <div class="flex justify-between bg-slate-50 px-2 py-1 rounded">
                                                        <span class="text-slate-600">${key.replace('_', ' ')}:</span>
                                                        <span class="font-bold text-slate-800">${val}/10</span>
                                                    </div>
                                                `).join('')}
                                            </div>
                                        ` : ''}
                                        <p class="text-xs text-slate-600 bg-slate-50 p-2 rounded border border-slate-100">${esc(turn.evaluation?.feedback || '')}</p>
                                    </div>
                                `}).join('')}
                            </div>
                        </div>
                    </div>
                </div>
            </div>
            
            <div class="flex justify-center gap-4">
                <button onclick="exportPDF()" class="px-8 py-3 bg-white border border-slate-300 text-slate-700 font-bold rounded-xl hover:bg-slate-50 transition-all flex items-center gap-2">
                    <i class="fas fa-download"></i> Export PDF
                </button>
                <button onclick="handleRestart()" class="px-8 py-3 font-bold rounded-xl shadow-lg transition-all flex items-center gap-2" style="background:#F7941D;color:#ffffff !important;border:none;cursor:pointer">
                    <i class="fas fa-undo"></i> Start New Session
                </button>
            </div>
        </div>
    `;
}

// ─────────────────────────────────────────────────────────────────────────────
// SHARED PDF TEMPLATE — used by both live interview download and
// historical report download from HR / Admin dashboards.
// Produces a clean single-page A4 report with exactly 6 sections:
//   1. Candidate Name  2. Years of Experience  3. Job Role
//   4. Score           5. Key Strengths & Areas for Improvement
//   6. Interview Summary
//
// Accepts a plain data object so it works whether or not appState is live.
// Special characters like ≥ are replaced with ASCII equivalents to avoid
// the jsPDF UTF-8 encoding bug that renders them as "e.
// ─────────────────────────────────────────────────────────────────────────────
function generateInterviewPDF(data) {
    // data = {
    //   candidateName, years, jdTitle, hrName,
    //   total, category, confidence, reasoning, thresholds,
    //   strengths[], weaknesses[], summary
    // }
    const { jsPDF } = window.jspdf;
    const pdf  = new jsPDF('p', 'mm', 'a4');
    const W    = pdf.internal.pageSize.getWidth();   // 210
    const H    = pdf.internal.pageSize.getHeight();  // 297
    const M    = 16;
    const col  = W - M * 2;

    // ── Palette ───────────────────────────────────────────────────────────────
    const NAVY    = [28, 43, 58];
    const ORANGE  = [247, 148, 29];
    const WHITE   = [255, 255, 255];
    const LIGHT   = [245, 247, 250];
    const BORDER  = [220, 226, 234];
    const SLATE   = [90, 108, 128];
    const INK     = [18, 28, 40];
    const G_FILL  = [236, 253, 242];
    const G_TXT   = [16, 75, 40];
    const G_BRD   = [16, 140, 64];
    const R_FILL  = [255, 238, 238];
    const R_TXT   = [120, 20, 20];
    const R_BRD   = [210, 32, 32];

    const recPalette = {
        HIRE    : { txt: [15, 110, 50],  bg: [230, 255, 240], brd: [15, 140, 55]  },
        CONSIDER: { txt: [140, 80, 0],   bg: [255, 249, 225], brd: [200, 130, 0]  },
        REJECT  : { txt: [160, 20, 20],  bg: [255, 235, 235], brd: [210, 32, 32]  },
    };

    // ── Helpers ───────────────────────────────────────────────────────────────
    const F  = (...c) => pdf.setFillColor(...c);
    const D  = (...c) => pdf.setDrawColor(...c);
    const C  = (...c) => pdf.setTextColor(...c);
    const TX = (s, z) => { pdf.setFont('helvetica', s); pdf.setFontSize(z); };
    const lw = w      => pdf.setLineWidth(w);
    const rr = (x, y, w, h, r, m) => pdf.roundedRect(x, y, w, h, r, r, m);
    const safe = v => (v === undefined || v === null || v === '' || v === 'N/A') ? null : String(v);

    // ── Data extraction ───────────────────────────────────────────────────────
    const candidateName = safe(data.candidateName) || 'N/A';
    const years         = safe(data.years);
    const yearsLabel    = years ? years + ' year' + (Number(years) === 1 ? '' : 's') : 'N/A';
    const jdTitle       = safe(data.jdTitle)       || 'N/A';
    const hrName        = safe(data.hrName)        || 'N/A';
    const total         = Number(data.total        || 0);
    const cat           = safe(data.category)      || 'N/A';
    const confidence    = safe(data.confidence)    || 'Medium';
    const reasoning     = safe(data.reasoning)     || '';
    const thr           = data.thresholds          || {};
    const strengths     = Array.isArray(data.strengths)  ? data.strengths  : [];
    const weaknesses    = Array.isArray(data.weaknesses) ? data.weaknesses : [];
    const summary       = safe(data.summary)       || 'No summary available.';
    const genDate       = new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'long', year: 'numeric' });
    const pal           = recPalette[cat] || recPalette.REJECT;

    // ─────────────────────────────────────────────────────────────────────────
    // HEADER
    // ─────────────────────────────────────────────────────────────────────────
    F(...NAVY); pdf.rect(0, 0, W, 46, 'F');
    F(...ORANGE); pdf.rect(0, 0, 4.5, 46, 'F');   // left accent
    F(...ORANGE); pdf.rect(0, 44.5, W, 1.5, 'F'); // bottom accent line

    TX('bold', 17); C(...WHITE);
    pdf.text('Interview Evaluation Report', M + 7, 17);

    TX('normal', 7.5); C(175, 192, 210);
    pdf.text('Gradient M IT Consulting & Services', M + 7, 25);
    TX('normal', 6.5); C(130, 152, 175);
    pdf.text('Confidential  |  For Internal Use Only', M + 7, 32);

    TX('normal', 6.5); C(130, 152, 175);
    pdf.text('Date of Report', W - M, 21, { align: 'right' });
    TX('bold', 8.5); C(...WHITE);
    pdf.text(genDate, W - M, 29, { align: 'right' });

    let y = 53;

    // ─────────────────────────────────────────────────────────────────────────
    // CANDIDATE INFORMATION BANNER
    // Three info cards: Candidate Name | Years of Experience | Job Role
    // ─────────────────────────────────────────────────────────────────────────
    const cardW = (col - 8) / 3;
    const cards = [
        { lbl: 'CANDIDATE NAME',       val: candidateName },
        { lbl: 'YEARS OF EXPERIENCE',  val: yearsLabel    },
        { lbl: 'JOB ROLE',             val: jdTitle       },
    ];

    cards.forEach((c, i) => {
        const cx = M + i * (cardW + 4);
        F(...LIGHT); D(...BORDER); lw(0.3);
        rr(cx, y, cardW, 20, 2, 'FD');
        // Orange top bar
        F(...ORANGE); pdf.rect(cx, y, cardW, 2.2, 'F');
        // Label
        TX('bold', 6); C(...SLATE);
        pdf.text(c.lbl, cx + 5, y + 8.5);
        // Value
        TX('bold', 10); C(...INK);
        const lines = pdf.splitTextToSize(c.val, cardW - 10);
        pdf.text(lines[0], cx + 5, y + 16);
    });

    y += 26;

    // ─────────────────────────────────────────────────────────────────────────
    // SCORE SECTION
    // ─────────────────────────────────────────────────────────────────────────
    // Divider label
    F(...ORANGE); rr(M, y, 3.5, 3.5, 1, 'F');
    TX('bold', 7.5); C(...ORANGE);
    pdf.text('SCORE', M + 8, y + 2.8);
    D(...BORDER); lw(0.25);
    pdf.line(M, y + 6, W - M, y + 6);
    y += 11;

    const scW = 44, scH = 36;

    // Score box (left — dark navy)
    F(...NAVY); rr(M, y, scW, scH, 3, 'F');
    TX('bold', 26); C(...ORANGE);
    pdf.text(total.toFixed(1), M + scW / 2, y + 19, { align: 'center' });
    TX('normal', 6.5); C(180, 196, 212);
    pdf.text('out of 100', M + scW / 2, y + 27, { align: 'center' });
    TX('bold', 5.5); C(140, 158, 178);
    pdf.text('RELEVANCE SCORE', M + scW / 2, y + 33, { align: 'center' });

    // Recommendation box (right — colour-coded)
    const rcX = M + scW + 5, rcW = col - scW - 5;
    F(...pal.bg); D(...pal.brd); lw(0.5);
    rr(rcX, y, rcW, scH, 3, 'FD');
    TX('bold', 6); C(...pal.txt);
    pdf.text('RECOMMENDATION', rcX + 7, y + 9);
    TX('bold', 19); C(...pal.txt);
    pdf.text(cat, rcX + 7, y + 24);
    TX('normal', 7); C(...pal.txt);
    pdf.text(confidence + ' Confidence', rcX + rcW - 7, y + 24, { align: 'right' });
    // ASCII >= to avoid jsPDF UTF-8 rendering bug with ≥
    TX('normal', 6); C(...pal.txt);
    pdf.text(
        'HIRE >= ' + (thr.HIRE || 80) + '  |  CONSIDER >= ' + (thr.CONSIDER || 60) + '  |  REJECT < ' + (thr.CONSIDER || 60),
        rcX + 7, y + 33
    );

    y += scH + 4;

    y += 3;

    // ─────────────────────────────────────────────────────────────────────────
    // KEY STRENGTHS & AREAS FOR IMPROVEMENT
    // ─────────────────────────────────────────────────────────────────────────
    F(...ORANGE); rr(M, y, 3.5, 3.5, 1, 'F');
    TX('bold', 7.5); C(...ORANGE);
    pdf.text('KEY STRENGTHS & AREAS FOR IMPROVEMENT', M + 8, y + 2.8);
    D(...BORDER); lw(0.25);
    pdf.line(M, y + 6, W - M, y + 6);
    y += 11;

    const cW = (col - 6) / 2;

    // Column headers
    F(...G_FILL); D(...G_BRD); lw(0.4);
    rr(M, y, cW, 8, 2, 'FD');
    TX('bold', 7.5); C(...G_TXT);
    pdf.text('Key Strengths', M + cW / 2, y + 5.5, { align: 'center' });

    F(...R_FILL); D(...R_BRD); lw(0.4);
    rr(M + cW + 6, y, cW, 8, 2, 'FD');
    TX('bold', 7.5); C(...R_TXT);
    pdf.text('Areas for Improvement', M + cW + 6 + cW / 2, y + 5.5, { align: 'center' });
    y += 11;

    const maxR = Math.max(strengths.length, weaknesses.length);
    for (let i = 0; i < maxR; i++) {
        const sT = strengths[i]  ? pdf.splitTextToSize((i + 1) + '. ' + strengths[i],  cW - 10) : [];
        const wT = weaknesses[i] ? pdf.splitTextToSize((i + 1) + '. ' + weaknesses[i], cW - 10) : [];
        const rh = Math.max(sT.length, wT.length, 1) * 4.2 + 5;

        if (i % 2 === 0) {
            F(249, 250, 252); D(...BORDER); lw(0.1);
            pdf.rect(M, y, col + 6, rh, 'FD');
        }
        if (sT.length) { F(...G_BRD); pdf.circle(M + 4, y + rh / 2, 1.2, 'F'); TX('normal', 8); C(...G_TXT); pdf.text(sT, M + 8, y + 4.5); }
        if (wT.length) { F(...R_BRD); pdf.circle(M + cW + 10, y + rh / 2, 1.2, 'F'); TX('normal', 8); C(...R_TXT); pdf.text(wT, M + cW + 14, y + 4.5); }
        D(...BORDER); lw(0.2);
        pdf.line(M + cW + 3, y + 1, M + cW + 3, y + rh - 1);
        y += rh;
    }

    y += 6;

    // ─────────────────────────────────────────────────────────────────────────
    // INTERVIEW SUMMARY
    // ─────────────────────────────────────────────────────────────────────────
    F(...ORANGE); rr(M, y, 3.5, 3.5, 1, 'F');
    TX('bold', 7.5); C(...ORANGE);
    pdf.text('INTERVIEW SUMMARY', M + 8, y + 2.8);
    D(...BORDER); lw(0.25);
    pdf.line(M, y + 6, W - M, y + 6);
    y += 11;

    const sLines = pdf.splitTextToSize(summary, col - 12);
    const sH     = sLines.length * 4.6 + 10;
    F(...LIGHT); D(...BORDER); lw(0.3);
    rr(M, y, col, sH, 2, 'FD');
    F(...NAVY); pdf.rect(M, y, 3, sH, 'F');
    TX('normal', 8.5); C(...INK);
    pdf.text(sLines, M + 8, y + 7);
    y += sH;

    // ─────────────────────────────────────────────────────────────────────────
    // FOOTER
    // ─────────────────────────────────────────────────────────────────────────
    F(...ORANGE); pdf.rect(0, H - 13, W, 0.8, 'F');
    F(...NAVY);   pdf.rect(0, H - 12.2, W, 12.2, 'F');
    TX('normal', 6.5); C(155, 175, 196);
    pdf.text('Gradient M IT Consulting & Services  |  Confidential', M, H - 5);
    C(195, 210, 228);
    pdf.text('Candidate: ' + candidateName + '  |  ' + genDate, W - M, H - 5, { align: 'right' });

    // ── Save ──────────────────────────────────────────────────────────────────
    const safeName = candidateName.replace(/[^a-zA-Z0-9]/g, '_');
    const dateStr  = new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }).replace(/ /g, '_');
    pdf.save('Interview_Report_' + safeName + '_' + dateStr + '.pdf');
}
async function exportPDF() {
    generateInterviewPDF({
        candidateName: appState.candidateName || 'N/A',
        years:         appState.years         || '',
        jdTitle:       appState.jdTitle       || 'N/A',
        hrName:        appState.hrName        || 'N/A',
        total:         appState.report?.relevanceScore?.total          || 0,
        category:      appState.report?.relevanceScore?.recommendation?.category   || 'N/A',
        confidence:    appState.report?.relevanceScore?.recommendation?.confidence  || 'Medium',
        reasoning:     appState.report?.relevanceScore?.recommendation?.reasoning   || '',
        thresholds:    appState.report?.relevanceScore?.recommendation?.thresholds  || {},
        strengths:     appState.report?.strengths  || [],
        weaknesses:    appState.report?.weaknesses || [],
        summary:       appState.report?.summary    || ''
    });
}

function handleRestart() {
    localStorage.removeItem('interviewState');
    appState = makeDefaultState(true);
    renderApp();
}

async function toggleHistory() {
    const panel = document.getElementById('historyPanel');
    const chevron = document.getElementById('historyChevron');
    
    if (panel.classList.contains('hidden')) {
        panel.classList.remove('hidden');
        chevron.classList.add('rotate-180');
        loadInterviewHistory();
    } else {
        panel.classList.add('hidden');
        chevron.classList.remove('rotate-180');
    }
}

async function loadInterviewHistory() {
    const content = document.getElementById('historyContent');
    try {
        // Use /api/admin/candidates instead of /api/interview-history because:
        //   1. /api/admin/candidates already filters by role (HR users see only their own)
        //   2. It returns candidate_name, score, recommendation — all fields we need
        //   3. /api/interview-history returns no candidate_name and shows ALL sessions
        //      so HR users get 403 when clicking reports that belong to other HRs
        const response = await fetch('/api/admin/candidates');
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const data = await response.json();

        const items = (data.candidates || []);

        if (!items.length) {
            content.innerHTML = '<p style="color:#94A3B8;font-size:13px">No interview history found.</p>';
            return;
        }

        // Sort newest first — guard against NaN timestamps
        const key = ts => {
            if (!ts) return 0;
            const norm = (ts.endsWith('Z') || ts.includes('+')) ? ts : ts + 'Z';
            const t = new Date(norm).getTime();
            return isNaN(t) ? 0 : t;
        };
        items.sort((a, b) => key(b.timestamp) - key(a.timestamp));

        const fmtDate = ts => {
            if (!ts) return 'N/A';
            const raw = ts.endsWith('Z') || ts.includes('+') ? ts : ts + 'Z';
            const d = new Date(raw);
            if (isNaN(d.getTime())) return ts;
            return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
        };

        const bmap = { HIRE: '#15803D', CONSIDER: '#92400E', REJECT: '#B91C1C' };
        const bgmap = { HIRE: '#DCFCE7', CONSIDER: '#FEF9C3', REJECT: '#FEE2E2' };

        content.innerHTML = items.map(c => `
            <div style="background:#fff;padding:14px 16px;border-radius:12px;margin-bottom:10px;border:1px solid #E8ECF0;cursor:pointer;transition:box-shadow .15s"
                 onmouseover="this.style.boxShadow='0 4px 16px rgba(0,0,0,.08)'" onmouseout="this.style.boxShadow='none'"
                 onclick="viewHistoryReport('${c.session_id}')">
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
                    <span style="font-weight:700;font-size:14px;color:#1a2738">${c.candidate_name || 'Unknown Candidate'}</span>
                    <span style="font-size:12px;color:#94A3B8">${fmtDate(c.timestamp)}</span>
                </div>
                <div style="display:flex;align-items:center;gap:10px">
                    <span style="font-size:20px;font-weight:800;color:${bmap[c.recommendation]||'#64748B'}">${(c.final_score||0).toFixed(1)}<span style="font-size:11px;color:#94A3B8">/100</span></span>
                    <span style="padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;background:${bgmap[c.recommendation]||'#F1F5F9'};color:${bmap[c.recommendation]||'#64748B'}">${c.recommendation||'N/A'}</span>
                    <span style="font-size:12px;color:#64748B;margin-left:auto">${c.jd_title||''}</span>
                </div>
            </div>`).join('');
    } catch (error) {
        content.innerHTML = '<p style="color:#EF4444;font-size:13px">Failed to load history: ' + error.message + '</p>';
    }
}

async function viewHistoryReport(sessionId) {
    try {
        const response = await fetch(`/api/interview-report/${sessionId}`);

        if (!response.ok) {
            const err = await response.json().catch(() => ({}));
            alert('Could not load this report: ' + (err.error || 'HTTP ' + response.status));
            return;
        }

        const data = await response.json();
        const blob = data.report;  // full stored blob

        // Populate appState from blob so renderReport() displays all fields correctly.
        // Previously only appState.report was set — candidate name, JD title, years,
        // and question type were all blank when viewing a historical report.
        appState.candidateName = blob.candidate_name || 'N/A';
        appState.jdTitle       = blob.jd_title       || 'N/A';
        appState.hrName        = blob.hr_name         || 'N/A';
        appState.years         = blob.years           || '';
        appState.questionType  = blob.question_type   || '';
        appState.report        = blob.report;
        appState.history       = blob.history         || [];
        appState.status        = 'COMPLETED';

        // Restore interview timing for duration display if available
        appState.interviewStartTime = null;
        appState.interviewEndTime   = null;

        renderApp();
    } catch (error) {
        alert('Failed to load interview report: ' + error.message);
    }
}

"""
Gunicorn configuration for Azure App Service — production tuned for 50 concurrent users.

Architecture note:
  Flask-SocketIO with eventlet MUST use exactly 1 worker process.
  Concurrency is handled by eventlet green threads, not OS processes.
  worker_connections controls how many simultaneous green threads are allowed.
"""
import os

# ── Binding ───────────────────────────────────────────────────────────────────
port = os.getenv('PORT', '8000')
bind = f'0.0.0.0:{port}'

# ── Workers ───────────────────────────────────────────────────────────────────
# Must be 1 for Flask-SocketIO + eventlet.
# WebSocket session affinity breaks with multiple workers.
workers      = 1
worker_class = 'eventlet'

# ── Connections ───────────────────────────────────────────────────────────────
# Each active interview session holds:
#   - 1 WebSocket connection (voice streaming)
#   - 2-3 HTTP connections (TTS, evaluate-response, generate-report)
# For 50 concurrent users: 50 × 4 = 200 connections minimum.
# Set to 500 to give 2.5× headroom for burst and admin/dashboard users.
worker_connections = 500

# ── Thread pool ───────────────────────────────────────────────────────────────
# Used by the parallel OpenAI calls inside generate_report and get_candidates.
# 50 users × 2 parallel calls each = up to 100 threads needed at peak.
# Set to 20 — requests queue briefly rather than OOM the container.
# Azure B2/B3 App Service plans handle this well; increase for P-tier.
threads = 1  # eventlet manages its own green threads — OS threads stay at 1

# ── Timeouts ─────────────────────────────────────────────────────────────────
# generate_report now runs 2 OpenAI calls in parallel (was 3 sequential).
# Worst case ~45s. Set timeout well above that.
timeout          = 180
keepalive        = 10   # keep idle connections alive longer — reduces reconnect overhead
graceful_timeout = 30

# ── Backlog ───────────────────────────────────────────────────────────────────
# Queue depth for incoming connections while the event loop is busy.
# Default is 2048; 64 is plenty for 50 users.
backlog = 64

# ── Logging ───────────────────────────────────────────────────────────────────
accesslog         = '-'
errorlog          = '-'
loglevel          = os.getenv('LOG_LEVEL', 'warning')  # 'info' is noisy in prod
access_log_format = '%(h)s "%(r)s" %(s)s %(b)s %(D)sms'

# ── Process naming ────────────────────────────────────────────────────────────
proc_name = 'voiceagent'

# ── Reload (dev only) ────────────────────────────────────────────────────────
reload = os.getenv('FLASK_DEBUG', 'false').lower() == 'true'

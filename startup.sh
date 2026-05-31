#!/bin/bash
# ── Azure App Service startup script ─────────────────────────────────────────
# Set this as your startup command in Azure Portal:
#   Configuration → General Settings → Startup Command:
#   bash startup.sh

set -e

echo "============================================"
echo "  Voice Agent — Starting up"
echo "  $(date)"
echo "============================================"

# ── Validate required environment variables ───────────────────────────────────
REQUIRED_VARS=(
    AZURE_OPENAI_KEY
    AZURE_OPENAI_ENDPOINT
    AZURE_SPEECH_KEY
    AZURE_SPEECH_REGION
    AZURE_STORAGE_ACCOUNT
    AZURE_STORAGE_KEY
    FLASK_SECRET_KEY
)

MISSING=0
for VAR in "${REQUIRED_VARS[@]}"; do
    if [ -z "${!VAR}" ]; then
        echo "ERROR: Required environment variable '$VAR' is not set."
        MISSING=1
    fi
done

if [ "$MISSING" -eq 1 ]; then
    echo ""
    echo "Set all required variables in:"
    echo "  Azure Portal → App Service → Configuration → Application Settings"
    exit 1
fi

echo "✓ All required environment variables are set"

# ── Install dependencies (Azure may not cache between deploys) ─────────────────
echo "Installing dependencies..."
pip install -r requirements.txt --quiet

# ── Start gunicorn with eventlet worker ───────────────────────────────────────
echo "Starting gunicorn..."
exec gunicorn \
    --config gunicorn.conf.py \
    "app:app"

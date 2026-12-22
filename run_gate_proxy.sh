#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [ -f .env ]; then
  set -a
  source .env
  set +a
fi
export PROXY_URL="${PROXY_URL:-http://127.0.0.1:8787}"
exec uvicorn server:app --host 127.0.0.1 --port 8787 --reload

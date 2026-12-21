#!/usr/bin/env sh
# Host-side liveness probe for Morrow app (plan §5 GET /healthz, §10 Setup).
# Container HEALTHCHECKs in Dockerfile.app and compose.yaml use an inline node
# fetch instead; this script is not copied into the image. The default stack
# publishes Caddy on configured host ports (default 80/443), not the app's
# internal port 3000, so pass a reachable base URL (or export APP_URL).
# Usage: ./deploy/healthcheck.sh [base_url]  (default $APP_URL or http://127.0.0.1:3000)
set -eu

BASE="${1:-${APP_URL:-http://127.0.0.1:3000}}"
# Strip one trailing slash so appending /healthz cannot double it (//healthz).
BASE="${BASE%/}"

if command -v curl >/dev/null 2>&1; then
  exec curl -fsS --max-time 5 "$BASE/healthz" >/dev/null
elif command -v wget >/dev/null 2>&1; then
  exec wget -qO- --timeout=5 "$BASE/healthz" >/dev/null
else
  node -e "fetch(process.argv[1]+'/healthz',{signal:AbortSignal.timeout(5000)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))" "$BASE"
fi

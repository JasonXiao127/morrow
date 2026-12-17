#!/usr/bin/env bash
# E2E runner: fresh DB, local server, node suite, teardown.
# Usage: E2E_BASE=http://127.0.0.1:4591 ./e2e.sh   (PORT default 4591)
set -euo pipefail
PORT="${PORT:-4591}"
LOCAL_E2E_BASE="http://127.0.0.1:${PORT}"
E2E_BASE="${E2E_BASE:-${LOCAL_E2E_BASE}}"
if [[ "${E2E_BASE}" != "${LOCAL_E2E_BASE}" ]]; then
  echo "FAIL E2E_BASE must target the throwaway server at ${LOCAL_E2E_BASE}; got ${E2E_BASE}" >&2
  exit 1
fi
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DB_DIR=""

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -n "${SRV:-}" ]]; then
    kill "${SRV}" 2>/dev/null || true
    wait "${SRV}" 2>/dev/null || true
    SRV=""
  fi
  if [[ -n "${DB_DIR}" ]]; then
    if [[ "${status}" -eq 0 ]]; then
      rm -rf "${DB_DIR}"
    else
      echo "e2e artifacts kept at ${DB_DIR}"
    fi
  fi
  exit "${status}"
}

on_signal() {
  exit 130
}

trap cleanup EXIT
trap on_signal INT TERM

# Fail before starting a server that would collide with an existing one.
if (exec 3<>"/dev/tcp/127.0.0.1/${PORT}") 2>/dev/null; then
  echo "FAIL port ${PORT} is already in use; set PORT to a free port"
  exit 1
fi

if [[ ! -f "${ROOT}/apps/web/dist/index.html" ]]; then
  if [[ "${SKIP_FRESH_GATE:-0}" == "1" ]]; then
    echo "fresh-install browser gate skipped (SKIP_FRESH_GATE=1)"
  else
    echo "FAIL apps/web/dist/index.html is missing; run pnpm build first (or set SKIP_FRESH_GATE=1)"
    exit 1
  fi
fi

DB_DIR="$(mktemp -d "${TMPDIR:-/tmp}/morrow-e2e.XXXXXX")"
mkdir -p \
  "${DB_DIR}/secrets" \
  "${DB_DIR}/data" \
  "${DB_DIR}/backups" \
  "${DB_DIR}/attachments" \
  "${DB_DIR}/home" \
  "${DB_DIR}/tmp"

export DATABASE_PATH="${DB_DIR}/app.db"
export SECRETS_DIR="${DB_DIR}/secrets"
export BACKUP_DIR="${DB_DIR}/backups"
export ATTACHMENTS_DIR="${DB_DIR}/attachments"
export SETUP_TOKEN="${SETUP_TOKEN:-e2e-refine-123}"
# First-run is open by default; the gate below asserts the simplified form.
export NODE_ENV=development
export PORT
export HOST=127.0.0.1
export APP_URL="http://127.0.0.1:${PORT}"
# Deterministic AI-off baseline. A developer shell that exported these must not
# change what the e2e suite proves.
export MCP_ENABLED=false

# The server child gets an explicit allowlisted environment. Never inherit
# ambient HERMES_*/VAPID_*/PUSH_*/BACKUP_*/TRUST_PROXY/.env-derived values from
# a developer or CI shell: this is a throwaway local instance.
NODE_BIN="$(command -v node)"
env -i \
  PATH="${PATH}" \
  HOME="${DB_DIR}/home" \
  TMPDIR="${DB_DIR}/tmp" \
  TZ=UTC \
  NODE_ENV=development \
  HOST=127.0.0.1 \
  PORT="${PORT}" \
  APP_URL="${APP_URL}" \
  DATABASE_PATH="${DATABASE_PATH}" \
  SECRETS_DIR="${SECRETS_DIR}" \
  BACKUP_DIR="${BACKUP_DIR}" \
  ATTACHMENTS_DIR="${ATTACHMENTS_DIR}" \
  SETUP_MODE=open \
  SETUP_TOKEN="${SETUP_TOKEN}" \
  MCP_ENABLED=false \
  LOG_LEVEL=error \
  "${NODE_BIN}" "${ROOT}/apps/server/dist/index.js" > "${DB_DIR}/server.log" 2>&1 &
SRV=$!

for i in $(seq 1 50); do
  if curl -sf "${E2E_BASE}/healthz" >/dev/null 2>&1; then break; fi
  sleep 0.2
  if [ "$i" = 50 ]; then echo "FAIL server did not start"; tail -20 "${DB_DIR}/server.log"; exit 1; fi
done

export E2E_BASE

CODE=0
env -i \
  PATH="${PATH}" \
  HOME="${DB_DIR}/home" \
  TMPDIR="${DB_DIR}/tmp" \
  E2E_BASE="${E2E_BASE}" \
  SETUP_TOKEN="${SETUP_TOKEN}" \
  E2E_PASSWORD="${E2E_PASSWORD:-e2e-password-12345}" \
  "${NODE_BIN}" "${ROOT}/apps/web/e2e/run.mjs" || CODE=$?
if [ "${CODE}" -ne 0 ]; then
  echo "node e2e failed with ${CODE}; skipping browser suite"
  echo "rerun: E2E_BASE=${E2E_BASE} ./e2e.sh"
  exit "${CODE}"
fi

# After setup, the first-run paths must flip back to sign-in.
SETUP_LOCATION="$(curl -s -o /dev/null -w '%{redirect_url}' -H 'Accept: text/html' "${E2E_BASE}/setup")"
case "${SETUP_LOCATION}" in
  *"/login") ;;
  *)
    echo "FAIL /setup should redirect to /login after setup (got ${SETUP_LOCATION})"
    exit 1
    ;;
esac
SETUP_STATUS_JSON="$(curl -s "${E2E_BASE}/api/setup/status")"
case "${SETUP_STATUS_JSON}" in
  *'"setupRequired":false'*) ;;
  *)
    echo "FAIL setup status after provisioning: ${SETUP_STATUS_JSON}"
    exit 1
    ;;
esac
echo "PASS first-run routing flips to sign-in after setup"

# Real browser gate (§4): Playwright proves the UI, not just the API.
# Artifacts stay inside the private throwaway DB_DIR (kept on failure).
export E2E_OUTPUT_DIR="${DB_DIR}/playwright"
if [ "${SKIP_BROWSER:-0}" != "1" ]; then
  echo "browser: per-worker playwright suite (first-run + core + reminder + product + mobile + proposals-mcp + offline-conflict)"
  BROWSER_CODE=0
  (cd "${ROOT}/apps/web" && npx playwright test --config=playwright.config.ts) || BROWSER_CODE=$?
  if [ "${BROWSER_CODE}" -ne 0 ]; then
    echo "FAIL browser suite (${BROWSER_CODE}); see ${E2E_OUTPUT_DIR}"
    exit "${BROWSER_CODE}"
  fi
else
  echo "browser: skipped (SKIP_BROWSER=1)"
fi
echo "rerun: E2E_BASE=${E2E_BASE} ./e2e.sh"
exit 0

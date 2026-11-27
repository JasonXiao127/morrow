#!/usr/bin/env bash
# Phase 5C: run the five exploratory personas against isolated servers.
#
#   ./scripts/qa-personas.sh
#
# Each persona gets its own temp directory, free port, and fresh SQLite DB.
# Artifacts from a failed persona stay in /tmp/morrow-qa/<run-id>/; the server
# log stays beside the temp DB when a persona fails. This is exploratory QA,
# not a release oracle.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PASSWORD="${E2E_PASSWORD:-e2e-password-12345}"
PERSONAS=(
  "Impatient Double-Clicker"
  "Flaky Commuter"
  "Boundary Fuzzer"
  "Nosy Member"
  "Keyboard-Only User"
)

if [[ ! -f "${ROOT}/apps/server/dist/index.js" ]]; then
  echo "FAIL apps/server/dist/index.js is missing; run pnpm build"
  exit 1
fi

passed=0
failed=0
failed_personas=()

for persona in "${PERSONAS[@]}"; do
  dir="$(mktemp -d "${TMPDIR:-/tmp}/morrow-qa-server.XXXXXX")"
  mkdir -p "${dir}/secrets" "${dir}/backups"
  port="$(node -e '
    const net = require("node:net");
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      console.log(server.address().port);
      server.close();
    });
  ')"
  base="http://127.0.0.1:${port}"
  env \
    NODE_ENV=test \
    HOST=127.0.0.1 \
    PORT="${port}" \
    APP_URL="${base}" \
    DATABASE_PATH="${dir}/morrow.db" \
    SECRETS_DIR="${dir}/secrets" \
    BACKUP_DIR="${dir}/backups" \
    SETUP_MODE=open \
    OPENCODE_URL="" \
    MCP_ENABLED=false \
    LOG_LEVEL=error \
    TZ=UTC \
    node "${ROOT}/apps/server/dist/index.js" >"${dir}/server.log" 2>&1 &
  server_pid=$!

  ready=0
  for _ in $(seq 1 100); do
    if curl -sf "${base}/healthz" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 0.1
  done
  if [[ "${ready}" != "1" ]]; then
    echo "FAIL ${persona}: server did not start"
    tail -20 "${dir}/server.log"
    kill "${server_pid}" 2>/dev/null || true
    failed=$((failed + 1))
    failed_personas+=("${persona}")
    continue
  fi

  echo "--- ${persona} ---"
  QA_BASE="${base}" E2E_PASSWORD="${PASSWORD}" \
    node "${ROOT}/scripts/qa-explore.mjs" "${persona}"
  code=$?

  kill "${server_pid}" 2>/dev/null || true
  wait "${server_pid}" 2>/dev/null || true

  if [[ "${code}" -eq 0 ]]; then
    passed=$((passed + 1))
    rm -rf "${dir}"
  else
    failed=$((failed + 1))
    failed_personas+=("${persona}")
    echo "server log kept at ${dir}/server.log"
  fi
done

echo
echo "personas: ${passed} passed, ${failed} failed"
if [[ "${failed}" -ne 0 ]]; then
  printf 'failed: %s\n' "${failed_personas[*]}"
  exit 1
fi

#!/usr/bin/env bash
# Phase 5C: run the five exploratory personas against isolated servers.
#
#   ./scripts/qa-personas.sh
#
# Each persona gets its own temp directory, free port, and fresh SQLite DB.
# Artifacts from a failed persona stay in a private mkdtemp directory; the
# server log stays beside the temp DB when a persona fails. This is exploratory
# QA, not a release oracle.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"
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
server_pid=""
current_dir=""
keep_current_dir=0

cleanup_current() {
  if [[ -n "${server_pid}" ]] && kill -0 "${server_pid}" 2>/dev/null; then
    kill "${server_pid}" 2>/dev/null || true
    wait "${server_pid}" 2>/dev/null || true
  fi
  server_pid=""
  if [[ -n "${current_dir}" && -d "${current_dir}" && "${keep_current_dir}" != "1" ]]; then
    rm -rf "${current_dir}"
  fi
  current_dir=""
}
on_signal() {
  keep_current_dir=0
  cleanup_current
  exit "$1"
}
trap cleanup_current EXIT
trap 'on_signal 130' INT
trap 'on_signal 143' TERM
trap 'on_signal 129' HUP

for persona in "${PERSONAS[@]}"; do
  dir="$(mktemp -d "${TMPDIR:-/tmp}/morrow-qa-server.XXXXXX")"
  current_dir="${dir}"
  keep_current_dir=0
  if [[ -z "${dir}" || ! -d "${dir}" ]]; then
    echo "FAIL could not create a private temporary directory" >&2
    exit 1
  fi
  mkdir -p "${dir}/secrets" "${dir}/backups" "${dir}/attachments" "${dir}/tmp"
  port="$(node -e '
    const net = require("node:net");
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      console.log(server.address().port);
      server.close();
    });
  ')"
  if [[ ! "${port}" =~ ^[0-9]+$ ]]; then
    echo "FAIL could not allocate a free local port" >&2
    exit 1
  fi
  base="http://127.0.0.1:${port}"
  env -i \
    PATH="${PATH}" \
    HOME="${dir}" \
    TMPDIR="${dir}/tmp" \
    LANG="${LANG:-C.UTF-8}" \
    NODE_ENV=test \
    HOST=127.0.0.1 \
    PORT="${port}" \
    APP_URL="${base}" \
    DATABASE_PATH="${dir}/morrow.db" \
    SECRETS_DIR="${dir}/secrets" \
    BACKUP_DIR="${dir}/backups" \
    ATTACHMENTS_DIR="${dir}/attachments" \
    SETUP_MODE=open \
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
    wait "${server_pid}" 2>/dev/null || true
    server_pid=""
    failed=$((failed + 1))
    failed_personas+=("${persona}")
    keep_current_dir=1
    continue
  fi

  echo "--- ${persona} ---"
  code=0
  QA_BASE="${base}" E2E_PASSWORD="${PASSWORD}" \
    node "${ROOT}/scripts/qa-explore.mjs" "${persona}" || code=$?

  kill "${server_pid}" 2>/dev/null || true
  wait "${server_pid}" 2>/dev/null || true
  server_pid=""

  if [[ "${code}" -eq 0 ]]; then
    passed=$((passed + 1))
    rm -rf "${dir}"
    current_dir=""
  else
    failed=$((failed + 1))
    failed_personas+=("${persona}")
    echo "server log kept at ${dir}/server.log"
    keep_current_dir=1
  fi
done

echo
echo "personas: ${passed} passed, ${failed} failed"
if [[ "${failed}" -ne 0 ]]; then
  printf 'failed: %s\n' "${failed_personas[*]}"
  exit 1
fi

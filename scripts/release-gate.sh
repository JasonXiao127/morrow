#!/usr/bin/env bash
# Morrow release gate. Runs every automated pre-release check against a clean,
# committed tree on the pinned Node 22 / pnpm 9.12.3 toolchain.
#
# Usage:
#   ./scripts/release-gate.sh          # all automated gates, including browser e2e
#   ./scripts/release-gate.sh --chaos  # also run the 200-sequence chaos fuzzer
#
# Automated coverage includes the local in-memory Web Push receiver (run by
# `pnpm test`), the HTTP contract and JSON backup round-trip checks, and an
# isolated Radicale CalDAV interop check in a throwaway container with its own
# temp Morrow server; none touch live deployment, .env, or ./data.
#
# Manual release gates that cannot be automated here remain in
# docs/RUNBOOK.md: real-device Web Push delivery and real CalDAV client interop.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

RUN_CHAOS=0
for arg in "$@"; do
  case "${arg}" in
    --chaos)
      RUN_CHAOS=1
      ;;
    -h|--help)
      sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "usage: ./scripts/release-gate.sh [--chaos]" >&2
      exit 2
      ;;
  esac
done

step() {
  printf '\n==> %s\n' "$*"
}

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

if [[ "${SKIP_BROWSER:-0}" == "1" || "${SKIP_FRESH_GATE:-0}" == "1" ]]; then
  fail "SKIP_BROWSER=1 and SKIP_FRESH_GATE=1 are not allowed in the release gate"
fi

CREATED_ENV=0
cleanup() {
  if [[ "${CREATED_ENV}" == "1" ]]; then
    rm -f "${ROOT}/.env"
  fi
}
trap cleanup EXIT

step "Checking committed tree and pinned toolchain"

if [[ -n "$(git status --porcelain)" ]]; then
  git status --short >&2
  fail "working tree is not clean; commit or stash changes before a release gate"
fi

NODE_VERSION="$(node -p 'process.versions.node')"
NODE_MAJOR="${NODE_VERSION%%.*}"
if [[ "${NODE_MAJOR}" != "22" ]]; then
  fail "Node 22 is required (found v${NODE_VERSION}); run 'nvm use' or use the Node 22 container"
fi

PNPM_VERSION="$(pnpm --version)"
if [[ "${PNPM_VERSION}" != "9.12.3" ]]; then
  fail "pnpm 9.12.3 is required (found ${PNPM_VERSION})"
fi

if ! command -v docker >/dev/null 2>&1; then
  fail "docker is required for the Compose and CalDAV interop gates"
fi
if ! docker compose version >/dev/null 2>&1; then
  fail "docker compose v2 is required for the Compose gate"
fi
docker info >/dev/null 2>&1 || fail "docker daemon is not running; start Docker before running the release gate"

COMMIT="$(git rev-parse HEAD)"
TAG="$(git describe --tags --exact-match 2>/dev/null || true)"
echo "Release candidate: ${COMMIT}${TAG:+ (${TAG})}"
if [[ -z "${TAG}" ]]; then
  echo "NOTE: HEAD is not tagged yet. Tag it only after the manual gates pass."
fi

step "Build"
pnpm build

step "Typecheck"
pnpm typecheck

step "Unit and integration tests"
pnpm test

step "Recurrence benchmark"
pnpm bench:recurrence

step "Age-encrypted restore drill"
pnpm drill:restore

step "HTTP contract verification"
pnpm verify:http

step "Backup JSON round-trip verification"
pnpm verify:backup

step "Production dependency audit"
pnpm audit --prod --audit-level high

step "Image digest pin check"
./deploy/pin-images.sh --check

step "Compose configuration matrix"
if [[ ! -f .env ]]; then
  cp .env.example .env
  CREATED_ENV=1
fi
docker compose config >/dev/null
docker compose -f compose.yaml -f compose.tailscale.yaml config >/dev/null
docker compose -f compose.yaml -f compose.external.yaml config >/dev/null
docker compose -f compose.yaml -f compose.loopback.yaml config >/dev/null
docker compose -f compose.yaml -f compose.dev.yaml config >/dev/null
docker compose -f compose.yaml -f compose.hermes.yaml config >/dev/null
docker compose -f compose.yaml -f compose.http.yaml config >/dev/null
cleanup
CREATED_ENV=0
echo "All seven Compose configurations are valid"

step "CalDAV Radicale interop (isolated throwaway container)"
# Uses the digest-pinned Radicale image and a temp Morrow server; clears reuse
# env vars so it never reads a live server, .env, or ./data, and never touches
# a live deployment.
env -u MORROW_URL -u MORROW_CALDAV_TOKEN pnpm verify:caldav

step "API and browser e2e (desktop + mobile)"
env \
  -u SKIP_BROWSER -u SKIP_FRESH_GATE \
  -u E2E_BASE -u E2E_WORKERS -u E2E_PASSWORD -u SETUP_TOKEN \
  -u QA_CHAOS -u QA_CHAOS_RUNS -u QA_SEED \
  ./e2e.sh

if [[ "${RUN_CHAOS}" == "1" ]]; then
  step "State-machine chaos (200 sequences)"
  env -u QA_CHAOS_RUNS -u QA_SEED -u E2E_WORKERS -u E2E_BASE -u E2E_PASSWORD \
    -u SETUP_TOKEN QA_CHAOS=1 pnpm --filter @morrow/web exec playwright test \
    e2e-browser/chaos-state-machine.spec.ts --project=desktop
fi

step "Final tree check"
if [[ -n "$(git status --porcelain)" ]]; then
  git status --short >&2
  fail "tree became dirty during the release gate"
fi

echo
echo "PASS: automated release gates passed for ${COMMIT}${TAG:+ (${TAG})}"
echo "Automated coverage included the local Web Push receiver in pnpm test and the"
echo "isolated Radicale CalDAV interop check above."
echo "Manual gates still required by docs/RUNBOOK.md:"
echo "  - real-device Web Push delivery (automated local receiver does not replace physical devices)"
echo "  - real CalDAV client interop (automated Radicale check does not replace physical clients; docs/CALDAV-INTEROP.md)"
echo "Deploy only from this commit; pass GIT_SHA=${COMMIT} when building the image."

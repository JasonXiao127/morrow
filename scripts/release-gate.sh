#!/usr/bin/env bash
# Morrow release gate. Runs every automated pre-release check against a clean,
# committed tree on the pinned Node 22 / pnpm 9.12.3 toolchain.
#
# Usage:
#   ./scripts/release-gate.sh          # all automated gates, including browser e2e
#   ./scripts/release-gate.sh --chaos  # also run the 200-sequence chaos fuzzer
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
      sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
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

step "Age-encrypted restore drill"
pnpm drill:restore

step "Production dependency audit"
pnpm audit --prod --audit-level high

step "Image digest pin check"
./deploy/pin-images.sh --check

step "Compose configuration matrix"
command -v docker >/dev/null 2>&1 || fail "docker is required for the Compose gate"
if ! docker compose version >/dev/null 2>&1; then
  fail "docker compose v2 is required for the Compose gate"
fi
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
cleanup
CREATED_ENV=0
echo "All six Compose configurations are valid"

step "API and browser e2e (desktop + mobile)"
./e2e.sh

if [[ "${RUN_CHAOS}" == "1" ]]; then
  step "State-machine chaos (200 sequences)"
  QA_CHAOS=1 pnpm --filter @morrow/web exec playwright test \
    e2e-browser/chaos-state-machine.spec.ts --project=desktop
fi

step "Final tree check"
if [[ -n "$(git status --porcelain)" ]]; then
  git status --short >&2
  fail "tree became dirty during the release gate"
fi

echo
echo "PASS: automated release gates passed for ${COMMIT}${TAG:+ (${TAG})}"
echo "Manual gates still required by docs/RUNBOOK.md:"
echo "  - real-device Web Push delivery"
echo "  - real CalDAV client interop (docs/CALDAV-INTEROP.md)"
echo "Deploy only from this commit; pass GIT_SHA=${COMMIT} when building the image."

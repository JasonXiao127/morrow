#!/usr/bin/env bash
# Pre-upgrade snapshot + rolling rebuild for Morrow.
#
# Usage:
#   ./deploy/upgrade.sh
#   COMPOSE_OVERLAY=compose.tailscale.yaml ./deploy/upgrade.sh
#   COMPOSE_FILES="compose.yaml compose.tailscale.yaml" ./deploy/upgrade.sh
#
# The script never runs `docker compose down -v`: the named volumes hold the
# database, attachments, backups and provider credentials.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

# Deploy only a committed source tree so the built image has reproducible
# provenance. ALLOW_DIRTY_DEPLOY=1 is an explicit development escape hatch and
# labels the image with a "-dirty" revision marker.
if [[ -n "$(git status --porcelain)" ]]; then
  if [[ "${ALLOW_DIRTY_DEPLOY:-0}" != "1" ]]; then
    echo "FAIL: working tree is not clean; commit changes before deploying." >&2
    echo "      (Development override: ALLOW_DIRTY_DEPLOY=1; image will be labelled dirty.)" >&2
    exit 1
  fi
  GIT_SHA="$(git rev-parse HEAD)-dirty"
  echo "WARNING: ALLOW_DIRTY_DEPLOY=1 set; deploying uncommitted tree as ${GIT_SHA}"
else
  GIT_SHA="$(git rev-parse HEAD)"
fi
export MORROW_GIT_SHA="${GIT_SHA}"
echo "Deploy revision: ${GIT_SHA}"

COMPOSE_ARGS=(-f compose.yaml)
if [[ -n "${COMPOSE_FILES:-}" ]]; then
  read -r -a FILES <<< "${COMPOSE_FILES}"
  COMPOSE_ARGS=()
  for file in "${FILES[@]}"; do COMPOSE_ARGS+=(-f "${file}"); done
elif [[ -n "${COMPOSE_OVERLAY:-}" ]]; then
  COMPOSE_ARGS+=(-f "${COMPOSE_OVERLAY}")
fi

compose() {
  docker compose "${COMPOSE_ARGS[@]}" "$@"
}

if compose ps --status running --services 2>/dev/null | grep -qx "app"; then
  echo "1/5 snapshotting SQLite before the upgrade..."
  # Run from packages/db so pnpm's nested better-sqlite3 symlink resolves; the
  # app's standalone /app working directory cannot require it.
  compose exec -T -w /app/packages/db app node --input-type=commonjs - <<'NODE'
const Database = require("better-sqlite3");
const fs = require("node:fs");
const path = require("node:path");

const databasePath = process.env.DATABASE_PATH || "/data/morrow.db";
const backupDir =
  process.env.BACKUP_DIR || path.join(path.dirname(databasePath), "backups");
fs.mkdirSync(backupDir, { recursive: true });
// Snapshots contain live task data: keep the directory owner-only alongside
// the 0600 snapshot files.
fs.chmodSync(backupDir, 0o700);
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const target = path.join(backupDir, `pre-upgrade-${stamp}.db`);
const quoted = `'${target.replaceAll("'", "''")}'`;

const db = new Database(databasePath);
try {
  db.pragma("busy_timeout = 5000");
  // VACUUM INTO writes a consistent standalone file from a live WAL database
  // without blocking readers.
  db.exec(`VACUUM INTO ${quoted}`);
  fs.chmodSync(target, 0o600);
} finally {
  db.close();
}

const check = new Database(target, { readonly: true });
let rows;
try {
  rows = check.pragma("integrity_check");
} finally {
  check.close();
}
const ok =
  Array.isArray(rows) &&
  rows.length > 0 &&
  rows.every((row) => row.integrity_check === "ok");
if (!ok) {
  console.error("pre-upgrade snapshot failed integrity_check", rows);
  process.exit(1);
}

// Keep the newest 3 pre-upgrade snapshots, matching the app's
// pre-migration retention. Other files in BACKUP_DIR are left alone.
const snapshots = fs
  .readdirSync(backupDir)
  .filter((name) => name.startsWith("pre-upgrade-") && name.endsWith(".db"))
  .map((name) => {
    const full = path.join(backupDir, name);
    try {
      const stat = fs.lstatSync(full);
      return stat.isFile() ? { full, mtime: stat.mtimeMs } : null;
    } catch {
      return null;
    }
  })
  .filter(Boolean)
  .sort((left, right) => right.mtime - left.mtime);
for (const snapshot of snapshots.slice(3)) {
  try {
    fs.unlinkSync(snapshot.full);
  } catch {
    // Best-effort cleanup; the new snapshot is already verified.
  }
}
console.log(target);
NODE
else
  echo "1/5 app is not running; skipping the pre-upgrade snapshot"
fi

echo "2/5 building images from ${GIT_SHA}..."
compose build --pull

APP_IMAGE="${MORROW_APP_IMAGE:-morrow-app}"
BUILT_REVISION="$(docker image inspect "${APP_IMAGE}" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)"
if [[ "${BUILT_REVISION}" != "${GIT_SHA}" ]]; then
  echo "FAIL: built ${APP_IMAGE} revision is '${BUILT_REVISION}', expected '${GIT_SHA}'" >&2
  exit 1
fi

echo "3/5 smoke-testing candidate image on a throwaway volume..."
CANDIDATE_NAME="morrow-candidate-$$"
cleanup_candidate() {
  docker rm -f "${CANDIDATE_NAME}" >/dev/null 2>&1 || true
}
trap cleanup_candidate EXIT
docker run -d --name "${CANDIDATE_NAME}" \
  --read-only \
  --tmpfs /data:rw,uid=10001,gid=10001 \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --network none \
  -e NODE_ENV=production \
  -e PORT=3000 \
  -e APP_URL=http://127.0.0.1:3000 \
  -e SETUP_MODE=token \
  -e SETUP_TOKEN=candidate-smoke-token \
  -e MCP_ENABLED=false \
  -e DATABASE_PATH=/data/morrow.db \
  -e SECRETS_DIR=/data/secrets \
  -e BACKUP_DIR=/data/backups \
  -e ATTACHMENTS_DIR=/data/attachments \
  "${APP_IMAGE}" >/dev/null
CANDIDATE_OK=0
for _ in $(seq 1 30); do
  if docker exec "${CANDIDATE_NAME}" node -e '
    Promise.all([
      fetch("http://127.0.0.1:3000/healthz"),
      fetch("http://127.0.0.1:3000/api/setup/status"),
    ]).then((responses) => process.exit(responses.every((r) => r.ok) ? 0 : 1))
      .catch(() => process.exit(1));
  ' >/dev/null 2>&1; then
    CANDIDATE_OK=1
    break
  fi
  sleep 1
done
if [[ "${CANDIDATE_OK}" != "1" ]]; then
  docker logs --tail=100 "${CANDIDATE_NAME}" >&2 || true
  cleanup_candidate
  trap - EXIT
  echo "FAIL: candidate image did not become healthy on a fresh volume" >&2
  exit 1
fi
cleanup_candidate
trap - EXIT
echo "candidate image healthy on a fresh volume"

echo "4/5 recreating containers (volumes preserved)..."
compose up -d --remove-orphans

echo "5/5 waiting for /readyz and verifying image revision..."
APP_ID="$(compose ps -q app)"
if [[ -z "${APP_ID}" ]]; then
  echo "FAIL: could not find the app container after compose up" >&2
  exit 1
fi
DEPLOYED_REVISION="$(docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "${APP_ID}" 2>/dev/null || true)"
if [[ "${DEPLOYED_REVISION}" != "${GIT_SHA}" ]]; then
  echo "FAIL: deployed image revision is '${DEPLOYED_REVISION}', expected '${GIT_SHA}'" >&2
  compose logs --tail=50 app >&2 || true
  exit 1
fi
for _ in $(seq 1 30); do
  if compose exec -T app node -e '
    const fs = require("node:fs");
    const dir = process.env.SECRETS_DIR || "/data/secrets";
    let token = process.env.READYZ_TOKEN;
    if (!token) {
      try { token = fs.readFileSync(`${dir}/readyz_token`, "utf8").trim(); } catch {}
    }
    fetch("http://127.0.0.1:3000/readyz", {
      headers: token ? { "x-readyz-token": token } : {},
    }).then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1));
  ' >/dev/null 2>&1; then
    echo "upgrade complete; revision ${GIT_SHA}; /readyz is healthy"
    exit 0
  fi
  sleep 1
done

echo "FAIL: /readyz did not become healthy" >&2
compose logs --tail=100 app >&2 || true
echo "The pre-upgrade snapshot, if one was taken, is in BACKUP_DIR (default: next to DATABASE_PATH; /data/backups in the default Docker layout)." >&2
exit 1

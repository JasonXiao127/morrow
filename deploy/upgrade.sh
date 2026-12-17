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
#
# If post-cutover verification fails, the previous app image is restored
# automatically and the failed image is preserved under a timestamped tag.
# Automatic rollback is image-only: it cannot undo forward-only database
# migrations. The pre-upgrade snapshot is never restored automatically; if the
# previous image still fails readiness after rollback, restore the snapshot
# manually with the documented procedure.
set -euo pipefail

# Preserve the operator-visible stderr so trap messages still reach it when a
# signal or failure interrupts a command that redirected stderr (readiness
# probes redirect both streams to /dev/null).
exec 8>&2

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

APP_IMAGE=""
IMAGE_TAG_BASE=""
UPGRADE_STAMP="$(date -u +%Y%m%d-%H%M%S)-$$"
FAILED_IMAGE_TAG=""
PREV_ROLLBACK_TAG=""
PREV_APP_ID=""
PREV_APP_IMAGE_ID=""
PREV_APP_REVISION=""
APP_CONTAINER_EXISTS=0
APP_WAS_RUNNING=0
SNAPSHOT_PATH=""
BUILD_ATTEMPTED=0
CUTOVER_STARTED=0
ROLLBACK_ATTEMPTED=0
ROLLBACK_FAILED=0
ROLLBACK_SUCCEEDED=0
KEEP_ROLLBACK_TAG=0
INTERRUPTED_SIGNAL=""
CANDIDATE_NAME=""
CANDIDATE_IMAGE_ID=""
BUILT_IMAGE_ID=""
LOCK_DIR=""
COMPOSE_CONFIG_TMP=""

TIMEOUT_BIN=""
if command -v timeout >/dev/null 2>&1; then
  TIMEOUT_BIN="$(command -v timeout)"
fi

compose() {
  docker compose "${COMPOSE_ARGS[@]}" "$@"
}

run_timed() {
  local cmd_pid=0 waited=0
  if [[ -n "${TIMEOUT_BIN}" ]]; then
    "${TIMEOUT_BIN}" -k 2 5 "$@" || return $?
    return 0
  fi
  # Bounded pure-bash fallback when coreutils `timeout` is unavailable.
  "$@" &
  cmd_pid=$!
  while kill -0 "${cmd_pid}" 2>/dev/null; do
    if (( waited >= 5 )); then
      kill -TERM "${cmd_pid}" 2>/dev/null || true
      sleep 1
      kill -KILL "${cmd_pid}" 2>/dev/null || true
      wait "${cmd_pid}" 2>/dev/null || true
      return 124
    fi
    sleep 1
    waited=$((waited + 1))
  done
  wait "${cmd_pid}" || return $?
  return 0
}

existing_app_container_id() {
  local out=""
  if ! out="$(compose ps -a -q app)"; then
    echo "FAIL: could not inspect the existing app container (docker compose ps failed); refusing to continue." >&2
    return 1
  fi
  printf '%s\n' "${out}" | head -n 1
}

running_app_container_id() {
  local out=""
  if ! out="$(compose ps -q app)"; then
    echo "FAIL: could not inspect the running app container (docker compose ps failed); refusing to continue." >&2
    return 1
  fi
  printf '%s\n' "${out}" | head -n 1
}

container_revision() {
  docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1" 2>/dev/null || true
}

cleanup_candidate() {
  if [[ -n "${CANDIDATE_NAME}" ]]; then
    docker rm -f "${CANDIDATE_NAME}" >/dev/null 2>&1 || true
    CANDIDATE_NAME=""
  fi
}

print_snapshot_path() {
  if [[ -n "${SNAPSHOT_PATH}" ]]; then
    echo "Pre-upgrade snapshot: ${SNAPSHOT_PATH}" >&2
  else
    echo "Pre-upgrade snapshot: none was taken (the app was not running before the upgrade)." >&2
  fi
  echo "The pre-upgrade snapshot, if one was taken, is in BACKUP_DIR (default: next to DATABASE_PATH; /data/backups in the default Docker layout)." >&2
}

wait_for_readyz() {
  local _attempt
  for _attempt in $(seq 1 30); do
    if run_timed docker compose "${COMPOSE_ARGS[@]}" exec -T app node -e '
      const fs = require("node:fs");
      const dir = process.env.SECRETS_DIR || "/data/secrets";
      // Match readSecret(): SECRETS_DIR/readyz_token wins over READYZ_TOKEN.
      let token = "";
      try { token = fs.readFileSync(`${dir}/readyz_token`, "utf8").trim(); } catch {}
      if (!token) token = process.env.READYZ_TOKEN || "";
      fetch("http://127.0.0.1:3000/readyz", {
        headers: token ? { "x-readyz-token": token } : {},
        signal: AbortSignal.timeout(3000),
      }).then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1));
    ' >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

resolve_app_image() {
  local resolved=""
  local config_output=""
  local config_status=0
  local compose_err=""
  local compose_stderr=""
  compose_err="$(mktemp "${TMPDIR:-/tmp}/morrow-compose-config.XXXXXX" 2>/dev/null || true)"
  COMPOSE_CONFIG_TMP="${compose_err}"
  if [[ -n "${compose_err}" ]]; then
    config_output="$(compose config --images app 2>"${compose_err}")" || config_status=$?
    compose_stderr="$(cat "${compose_err}" 2>/dev/null || true)"
    rm -f "${compose_err}" >/dev/null 2>&1 || true
    COMPOSE_CONFIG_TMP=""
  else
    config_output="$(compose config --images app 2>/dev/null)" || config_status=$?
  fi
  if [[ "${config_status}" != "0" ]]; then
    if [[ -n "${compose_stderr}" ]]; then
      printf '%s\n' "${compose_stderr}" >&2
    fi
    return 1
  fi
  resolved="${config_output%%$'\n'*}"
  resolved="${resolved%$'\r'}"
  resolved="${resolved#"${resolved%%[![:space:]]*}"}"
  resolved="${resolved%"${resolved##*[![:space:]]}"}"
  printf '%s' "${resolved}"
}

acquire_fallback_lock() {
  local lock_dir="$1"
  local pid_file="${lock_dir}/pid"
  local owner_pid=""
  local tries=0
  local stale_dir="${lock_dir}.stale.$$"

  if mkdir "${lock_dir}" 2>/dev/null; then
    if ! printf '%s\n' "$$" > "${pid_file}" 2>/dev/null; then
      rm -rf "${lock_dir}" >/dev/null 2>&1 || true
      echo "FAIL: could not write owner PID to upgrade lock ${lock_dir}." >&2
      exit 1
    fi
    LOCK_DIR="${lock_dir}"
    return 0
  fi

  while [[ ! -r "${pid_file}" && "${tries}" -lt 10 ]]; do
    sleep 0.1
    tries=$((tries + 1))
  done
  if [[ -r "${pid_file}" ]]; then
    IFS= read -r owner_pid < "${pid_file}" || true
  fi
  owner_pid="${owner_pid//[[:space:]]/}"
  if [[ "${owner_pid}" =~ ^[0-9]+$ ]] && kill -0 "${owner_pid}" 2>/dev/null; then
    echo "FAIL: another upgrade is already in progress (lock: ${lock_dir}, owner PID ${owner_pid})." >&2
    exit 1
  fi

  # Owner is missing or dead: move the stale directory aside atomically before
  # reclaiming it so two contenders cannot delete each other's fresh lock.
  # Verify the moved directory still belongs to the owner we observed: if it
  # changed hands to another contender, restore it and refuse to steal it.
  if mv "${lock_dir}" "${stale_dir}" 2>/dev/null; then
    local moved_pid=""
    if [[ -r "${stale_dir}/pid" ]]; then
      IFS= read -r moved_pid < "${stale_dir}/pid" || true
    fi
    moved_pid="${moved_pid//[[:space:]]/}"
    if [[ "${moved_pid}" != "${owner_pid}" ]] || { [[ "${moved_pid}" =~ ^[0-9]+$ ]] && kill -0 "${moved_pid}" 2>/dev/null; }; then
      if [[ ! -e "${lock_dir}" ]]; then
        if ! mv "${stale_dir}" "${lock_dir}" 2>/dev/null; then
          echo "WARNING: could not restore moved upgrade lock ${stale_dir}; preserving it for inspection." >&2
        fi
      else
        echo "WARNING: could not restore moved upgrade lock because ${lock_dir} was recreated; preserving ${stale_dir}." >&2
      fi
      echo "FAIL: upgrade lock ${lock_dir} changed hands while reclaiming a stale lock (moved owner PID '${moved_pid:-unknown}', observed '${owner_pid:-unknown}'); refusing to steal active lock." >&2
      exit 1
    fi
    rm -rf "${stale_dir}" >/dev/null 2>&1 || true
  fi
  if mkdir "${lock_dir}" 2>/dev/null; then
    if ! printf '%s\n' "$$" > "${pid_file}" 2>/dev/null; then
      rm -rf "${lock_dir}" >/dev/null 2>&1 || true
      echo "FAIL: could not write owner PID to upgrade lock ${lock_dir}." >&2
      exit 1
    fi
    LOCK_DIR="${lock_dir}"
    return 0
  fi
  echo "FAIL: another upgrade is already in progress (lock: ${lock_dir})." >&2
  exit 1
}

acquire_upgrade_lock() {
  local lock_path=""
  lock_path="$(git rev-parse --git-path morrow-upgrade.lock 2>/dev/null || true)"
  if [[ -z "${lock_path}" ]]; then
    lock_path="${TMPDIR:-/tmp}/morrow-upgrade.lock"
  fi
  if command -v flock >/dev/null 2>&1; then
    exec 9>"${lock_path}" || {
      echo "FAIL: could not open upgrade lock ${lock_path}." >&2
      exit 1
    }
    if ! flock -n 9; then
      echo "FAIL: another upgrade is already in progress (lock: ${lock_path})." >&2
      exit 1
    fi
  else
    acquire_fallback_lock "${lock_path}.d"
  fi
}

on_signal() {
  local sig="$1"
  local code="$2"
  exec 2>&8
  trap - INT TERM HUP
  INTERRUPTED_SIGNAL="${sig}"
  echo "INTERRUPTED: received SIG${sig}; stopping upgrade." >&2
  exit "${code}"
}

on_exit() {
  local exit_status=$?
  local rollback_tag_removable=0
  local pre_cutover_restored=0
  exec 2>&8
  trap - EXIT INT TERM HUP
  set +e

  if [[ -n "${COMPOSE_CONFIG_TMP}" ]]; then
    rm -f "${COMPOSE_CONFIG_TMP}" >/dev/null 2>&1 || true
    COMPOSE_CONFIG_TMP=""
  fi

  cleanup_candidate

  if [[ "${CUTOVER_STARTED}" == "0" && "${exit_status}" != "0" && "${BUILD_ATTEMPTED}" == "1" && -n "${PREV_APP_IMAGE_ID}" && -n "${APP_IMAGE}" ]]; then
    if docker tag "${PREV_APP_IMAGE_ID}" "${APP_IMAGE}" >/dev/null 2>&1; then
      echo "Restored previous image ${PREV_APP_IMAGE_ID} to ${APP_IMAGE} after pre-cutover failure." >&2
      pre_cutover_restored=1
    else
      echo "WARNING: could not restore previous image ${PREV_APP_IMAGE_ID} to ${APP_IMAGE} after pre-cutover failure; keeping rollback tag ${PREV_ROLLBACK_TAG}." >&2
      KEEP_ROLLBACK_TAG=1
    fi
  fi

  if [[ "${KEEP_ROLLBACK_TAG}" != "1" && "${ROLLBACK_FAILED}" != "1" ]]; then
    if [[ -z "${INTERRUPTED_SIGNAL}" && "${exit_status}" == "0" ]]; then
      rollback_tag_removable=1
    elif [[ -z "${INTERRUPTED_SIGNAL}" && "${ROLLBACK_SUCCEEDED}" == "1" ]]; then
      rollback_tag_removable=1
    elif [[ "${CUTOVER_STARTED}" == "0" ]]; then
      if [[ "${BUILD_ATTEMPTED}" == "0" ]]; then
        rollback_tag_removable=1
      elif [[ "${pre_cutover_restored}" == "1" ]]; then
        rollback_tag_removable=1
      fi
    fi
  fi

  if [[ "${rollback_tag_removable}" == "1" && -n "${PREV_ROLLBACK_TAG}" ]]; then
    docker image rm "${PREV_ROLLBACK_TAG}" >/dev/null 2>&1 || true
  elif [[ -n "${PREV_ROLLBACK_TAG}" && "${exit_status}" != "0" && "${ROLLBACK_SUCCEEDED}" != "1" ]]; then
    if [[ -n "${INTERRUPTED_SIGNAL}" ]]; then
      if [[ "${CUTOVER_STARTED}" == "1" && "${ROLLBACK_ATTEMPTED}" == "1" ]]; then
        echo "INTERRUPTED: received SIG${INTERRUPTED_SIGNAL} while rollback was in progress; rollback did not complete. Previous image rollback tag preserved: ${PREV_ROLLBACK_TAG}" >&2
      elif [[ "${CUTOVER_STARTED}" == "1" ]]; then
        echo "INTERRUPTED: received SIG${INTERRUPTED_SIGNAL} after cutover; automatic rollback was not attempted. Previous image rollback tag preserved: ${PREV_ROLLBACK_TAG}" >&2
      else
        echo "INTERRUPTED: received SIG${INTERRUPTED_SIGNAL} before cutover; previous image rollback tag preserved: ${PREV_ROLLBACK_TAG}" >&2
      fi
      print_snapshot_path
    elif [[ "${CUTOVER_STARTED}" == "1" && "${ROLLBACK_ATTEMPTED}" == "0" && "${ROLLBACK_FAILED}" != "1" ]]; then
      echo "ERROR: upgrade exited unexpectedly after cutover; automatic rollback was not attempted. Previous image rollback tag preserved: ${PREV_ROLLBACK_TAG}" >&2
      print_snapshot_path
    fi
  fi

  if [[ -n "${LOCK_DIR}" ]]; then
    rm -rf "${LOCK_DIR}" >/dev/null 2>&1 || true
  fi

  exit "${exit_status}"
}

rollback_after_cutover_failure() {
  local reason="$1"
  local failed_image_id=""
  local failed_container_id=""
  local rollback_app_id=""
  local rollback_image_id=""
  local rollback_revision=""

  ROLLBACK_ATTEMPTED=1
  echo "FAIL: ${reason}" >&2
  echo "NOTE: automatic rollback restores only the container image; it cannot undo forward-only database migrations." >&2
  compose logs --tail=100 app >&2 || true

  echo "Preserving failed image as ${FAILED_IMAGE_TAG} for inspection..." >&2
  failed_image_id="${CANDIDATE_IMAGE_ID}"
  if [[ -n "${failed_image_id}" ]] && ! docker image inspect "${failed_image_id}" >/dev/null 2>&1; then
    failed_image_id=""
  fi
  if [[ -z "${failed_image_id}" ]]; then
    failed_image_id="$(docker image inspect --format '{{.Id}}' "${APP_IMAGE}" 2>/dev/null || true)"
  fi
  if [[ -z "${failed_image_id}" ]]; then
    if ! failed_container_id="$(running_app_container_id)"; then
      failed_container_id=""
    fi
    if [[ -n "${failed_container_id}" ]]; then
      failed_image_id="$(docker inspect --format '{{.Image}}' "${failed_container_id}" 2>/dev/null || true)"
    fi
  fi
  if [[ -n "${failed_image_id}" ]]; then
    if docker tag "${failed_image_id}" "${FAILED_IMAGE_TAG}" >/dev/null 2>&1; then
      echo "Failed image preserved as ${FAILED_IMAGE_TAG} (${failed_image_id})." >&2
    else
      echo "WARNING: could not tag failed image ${failed_image_id} as ${FAILED_IMAGE_TAG}." >&2
    fi
  else
    echo "WARNING: could not determine the failed image ID for preservation." >&2
  fi

  if [[ -z "${PREV_APP_IMAGE_ID}" ]]; then
    if [[ "${APP_CONTAINER_EXISTS}" == "1" ]]; then
      echo "ROLLBACK FAILED: previous app container ${PREV_APP_ID} existed before cutover but its image was not captured; cannot restore a previous image. The failed container is left in place for inspection." >&2
    else
      echo "ROLLBACK FAILED: no previous app container existed before cutover; cannot restore a previous image. The failed container is left in place for inspection." >&2
    fi
    ROLLBACK_FAILED=1
    print_snapshot_path
    return 1
  fi

  echo "Restoring previous image ${PREV_APP_IMAGE_ID} (revision ${PREV_APP_REVISION:-unknown}) to ${APP_IMAGE}..." >&2
  if ! docker tag "${PREV_APP_IMAGE_ID}" "${APP_IMAGE}" >/dev/null 2>&1; then
    echo "ROLLBACK FAILED: could not restore ${APP_IMAGE} to previous image ${PREV_APP_IMAGE_ID}; the failed container is left in place for inspection." >&2
    ROLLBACK_FAILED=1
    print_snapshot_path
    return 1
  fi

  if ! compose up -d --no-build --pull never --force-recreate --remove-orphans; then
    echo "ROLLBACK FAILED: could not recreate the app container with the previous image." >&2
    ROLLBACK_FAILED=1
    print_snapshot_path
    return 1
  fi

  if ! rollback_app_id="$(running_app_container_id)"; then
    rollback_app_id=""
  fi
  if [[ -z "${rollback_app_id}" ]]; then
    echo "ROLLBACK FAILED: could not find the app container after restoring the previous image." >&2
    ROLLBACK_FAILED=1
    print_snapshot_path
    return 1
  fi

  rollback_image_id="$(docker inspect --format '{{.Image}}' "${rollback_app_id}" 2>/dev/null || true)"
  if [[ "${rollback_image_id}" != "${PREV_APP_IMAGE_ID}" ]]; then
    echo "ROLLBACK FAILED: restored container image is '${rollback_image_id}', expected previous image '${PREV_APP_IMAGE_ID}'." >&2
    ROLLBACK_FAILED=1
    print_snapshot_path
    return 1
  fi

  rollback_revision="$(container_revision "${rollback_app_id}")"
  if [[ -n "${PREV_APP_REVISION}" && "${rollback_revision}" != "${PREV_APP_REVISION}" ]]; then
    echo "ROLLBACK FAILED: restored container revision is '${rollback_revision}', expected previous revision '${PREV_APP_REVISION}'." >&2
    ROLLBACK_FAILED=1
    print_snapshot_path
    return 1
  fi

  if wait_for_readyz; then
    echo "ROLLBACK SUCCEEDED: restored previous image ${PREV_APP_IMAGE_ID} (revision ${rollback_revision:-unknown}); /readyz is healthy." >&2
    echo "Failed image preserved as ${FAILED_IMAGE_TAG} for inspection." >&2
    print_snapshot_path
    ROLLBACK_SUCCEEDED=1
    return 0
  fi

  echo "ROLLBACK FAILED: restored container did not become healthy on /readyz; logs follow." >&2
  compose logs --tail=100 app >&2 || true
  echo "WARNING: the database schema may have been migrated forward by the failed upgrade. Automatic rollback only restored the previous container image and never restores the database." >&2
  echo "Manual recovery: stop the app, restore the pre-upgrade snapshot listed below using the documented restore procedure, then start the previous image. Do not rely on automatic rollback to undo schema migrations." >&2
  ROLLBACK_FAILED=1
  print_snapshot_path
  return 1
}

# Acquire the lock before any upgrade work; the EXIT trap releases fallback
# mkdir locks and flock releases its file descriptor when the process exits.
# Signal traps avoid re-entrant rollback work and report interruptions in
# on_exit while keeping the previous image's rollback tag.
trap 'on_signal TERM 143' TERM
trap 'on_signal INT 130' INT
trap 'on_signal HUP 129' HUP
trap on_exit EXIT
acquire_upgrade_lock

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

if ! APP_IMAGE="$(resolve_app_image)"; then
  echo "FAIL: could not resolve the app image reference from compose (docker compose config --images app failed)." >&2
  exit 1
fi
if [[ -z "${APP_IMAGE}" ]]; then
  echo "FAIL: could not resolve the app image reference from compose (docker compose config --images app returned nothing)." >&2
  exit 1
fi
if [[ "${APP_IMAGE}" == *"@"* ]]; then
  echo "FAIL: compose resolves the app image to digest reference '${APP_IMAGE}'; digest references cannot be retagged for rollback. Use a tagged image reference." >&2
  exit 1
fi
IMAGE_TAG_BASE="${APP_IMAGE}"
if [[ "${APP_IMAGE##*/}" == *:* ]]; then
  IMAGE_TAG_BASE="${APP_IMAGE%:*}"
fi
FAILED_IMAGE_TAG="${IMAGE_TAG_BASE}:failed-${UPGRADE_STAMP}"
echo "Compose app image: ${APP_IMAGE}"

# Capture the previous app container and image even if it is stopped, so a
# failed cutover can be rolled back to the exact image that was serving
# traffic. Only a running app is snapshotted.
if ! RUNNING_SERVICES="$(compose ps --status running --services)"; then
  echo "FAIL: could not determine whether the app is running (docker compose ps failed); refusing to upgrade because the snapshot and rollback image could not be captured." >&2
  exit 1
fi
if printf '%s\n' "${RUNNING_SERVICES}" | grep -qx "app"; then
  APP_WAS_RUNNING=1
fi

if ! PREV_APP_ID="$(existing_app_container_id)"; then
  exit 1
fi
if [[ -n "${PREV_APP_ID}" ]]; then
  APP_CONTAINER_EXISTS=1
  PREV_APP_IMAGE_ID="$(docker inspect --format '{{.Image}}' "${PREV_APP_ID}" 2>/dev/null || true)"
  if [[ -z "${PREV_APP_IMAGE_ID}" ]]; then
    echo "FAIL: previous app container '${PREV_APP_ID}' exists but its image ID could not be inspected; refusing to upgrade because automatic rollback would be unavailable." >&2
    exit 1
  fi
  PREV_APP_REVISION="$(container_revision "${PREV_APP_ID}")"
  PREV_ROLLBACK_TAG="${IMAGE_TAG_BASE}:rollback-${UPGRADE_STAMP}"
  if ! docker tag "${PREV_APP_IMAGE_ID}" "${PREV_ROLLBACK_TAG}" >/dev/null 2>&1; then
    echo "FAIL: could not tag previous image ${PREV_APP_IMAGE_ID} as ${PREV_ROLLBACK_TAG} for rollback; refusing to upgrade." >&2
    PREV_ROLLBACK_TAG=""
    exit 1
  fi
  echo "Previous app image: ${PREV_APP_IMAGE_ID} (revision ${PREV_APP_REVISION:-unknown}); rollback tag ${PREV_ROLLBACK_TAG}"
fi

if [[ "${APP_WAS_RUNNING}" == "1" ]]; then
  echo "1/5 snapshotting SQLite before the upgrade..."
  # Run from packages/db so pnpm's nested better-sqlite3 symlink resolves; the
  # app's standalone /app working directory cannot require it.
  SNAPSHOT_PATH="$(compose exec -T -w /app/packages/db app node --input-type=commonjs - <<'NODE'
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
)"
  echo "Pre-upgrade snapshot: ${SNAPSHOT_PATH}"
else
  echo "1/5 app is not running; skipping the pre-upgrade snapshot"
fi

echo "2/5 building images from ${GIT_SHA}..."
BUILD_ATTEMPTED=1
if ! compose build --pull; then
  echo "FAIL: compose build failed" >&2
  exit 1
fi

BUILT_REVISION="$(docker image inspect "${APP_IMAGE}" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)"
if [[ "${BUILT_REVISION}" != "${GIT_SHA}" ]]; then
  echo "FAIL: built ${APP_IMAGE} revision is '${BUILT_REVISION}', expected '${GIT_SHA}'" >&2
  exit 1
fi
BUILT_IMAGE_ID="$(docker image inspect "${APP_IMAGE}" --format '{{.Id}}' 2>/dev/null || true)"
if [[ -z "${BUILT_IMAGE_ID}" ]]; then
  echo "FAIL: could not inspect built image ${APP_IMAGE} ID" >&2
  exit 1
fi
CANDIDATE_IMAGE_ID="${BUILT_IMAGE_ID}"

echo "3/5 smoke-testing candidate image on a throwaway volume..."
CANDIDATE_NAME="morrow-candidate-$$"
if ! docker run -d --name "${CANDIDATE_NAME}" \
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
  "${APP_IMAGE}" >/dev/null; then
  echo "FAIL: candidate image ${APP_IMAGE} failed to start" >&2
  exit 1
fi
CANDIDATE_OK=0
for _ in $(seq 1 30); do
  if run_timed docker exec "${CANDIDATE_NAME}" node -e '
    Promise.all([
      fetch("http://127.0.0.1:3000/healthz", { signal: AbortSignal.timeout(3000) }),
      fetch("http://127.0.0.1:3000/api/setup/status", { signal: AbortSignal.timeout(3000) }),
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
  echo "FAIL: candidate image did not become healthy on a fresh volume" >&2
  exit 1
fi
cleanup_candidate
echo "candidate image healthy on a fresh volume"

echo "4/5 recreating containers (volumes preserved)..."
CUTOVER_STARTED=1
if ! compose up -d --remove-orphans; then
  rollback_after_cutover_failure "compose up failed during cutover" || true
  exit 1
fi

echo "5/5 waiting for /readyz and verifying image revision..."
if ! APP_ID="$(running_app_container_id)"; then
  rollback_after_cutover_failure "could not query the app container after compose up" || true
  exit 1
fi
if [[ -z "${APP_ID}" ]]; then
  rollback_after_cutover_failure "could not find the app container after compose up" || true
  exit 1
fi
DEPLOYED_IMAGE_ID="$(docker inspect --format '{{.Image}}' "${APP_ID}" 2>/dev/null || true)"
if [[ "${DEPLOYED_IMAGE_ID}" != "${CANDIDATE_IMAGE_ID}" ]]; then
  rollback_after_cutover_failure "deployed image ID is '${DEPLOYED_IMAGE_ID}', expected built image '${CANDIDATE_IMAGE_ID}' from ${APP_IMAGE}" || true
  exit 1
fi
DEPLOYED_REVISION="$(container_revision "${APP_ID}")"
if [[ "${DEPLOYED_REVISION}" != "${GIT_SHA}" ]]; then
  rollback_after_cutover_failure "deployed image revision is '${DEPLOYED_REVISION}', expected '${GIT_SHA}'" || true
  exit 1
fi
if wait_for_readyz; then
  echo "upgrade complete; revision ${GIT_SHA}; /readyz is healthy"
  exit 0
fi
rollback_after_cutover_failure "/readyz did not become healthy" || true
exit 1

#!/usr/bin/env bash
# Secondary volume-level SQLite snapshot (stopgap; not the supported path).
# Supported nightly path (§6): the app scheduler runs runBackupNow() daily
# (JSON export + 14 daily / 8 weekly / 6 monthly retention + /api/backup/runs
# ledger). Keep this script only as a secondary crash-consistency snapshot;
# do not rely on it for restore drills (use JSON export → wipe → import).
# Usage: BACKUP_DIR=/data/backups DATABASE_PATH=/data/morrow.db ./deploy/backup-cron.sh
# Cron (optional secondary): 0 3 * * * /opt/morrow/deploy/backup-cron.sh >>/var/log/morrow-backup.log 2>&1
# The script does not source .env: export DATABASE_PATH (and BACKUP_DIR to
# override) explicitly in the crontab.
set -euo pipefail
umask 077

DATABASE_PATH="${DATABASE_PATH:-/data/morrow.db}"
# Mirror upgrade.sh: backups default next to the effective database path
# ($(dirname "$DATABASE_PATH")/backups) when BACKUP_DIR is unset/empty.
BACKUP_DIR="${BACKUP_DIR:-$(dirname "$DATABASE_PATH")/backups}"
KEEP_DAILY="${KEEP_DAILY:-14}"

# Validate before writing or deleting anything: the prune step feeds this
# into shell arithmetic (`$((KEEP_DAILY + 1))`), where 0/-1 would delete
# every snapshot (including the one just written) and non-numeric or
# arithmetic-shaped values (foo, 2.5, 1-1) would misbehave or crash late.
if ! [[ "$KEEP_DAILY" =~ ^[1-9][0-9]{0,5}$ ]]; then
  echo "backup-cron: KEEP_DAILY must be a positive integer from 1 to 999999 (got '$KEEP_DAILY')" >&2
  exit 1
fi

if [[ ! -f "$DATABASE_PATH" ]]; then
  echo "backup-cron: no database at $DATABASE_PATH" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

# -wal/-shm safe copy: sqlite3 .backup when the CLI is new enough, else
# better-sqlite3's online backup. Migration 0023 uses unixepoch(...,'subsec')
# (SQLite 3.42+), so an older host CLI cannot safely inspect the schema.
# Never fall back to `cp`: copying only the main file can miss committed WAL
# pages and produce a silently incomplete snapshot.
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="$BACKUP_DIR/morrow-$STAMP.db"
# Atomic write: back up to a temp file in the same directory and rename
# into place only on success, so a failed/interrupted backup never leaves
# a partial $DEST behind to count against the retention slots.
TMP_DEST="$BACKUP_DIR/.morrow-backup-$STAMP.tmp.$$"
trap 'rm -f "$TMP_DEST"' EXIT
SQLITE3_USABLE=0
if command -v sqlite3 >/dev/null 2>&1; then
  SQLITE3_VERSION="$(sqlite3 --version 2>/dev/null | awk '{print $1}')"
  SQLITE3_MAJOR="${SQLITE3_VERSION%%.*}"
  SQLITE3_REST="${SQLITE3_VERSION#*.}"
  SQLITE3_MINOR="${SQLITE3_REST%%.*}"
  if [[ "$SQLITE3_MAJOR" =~ ^[0-9]+$ && "$SQLITE3_MINOR" =~ ^[0-9]+$ ]] &&
    ((SQLITE3_MAJOR > 3 || (SQLITE3_MAJOR == 3 && SQLITE3_MINOR >= 42))); then
    SQLITE3_USABLE=1
  fi
fi
if [[ "$SQLITE3_USABLE" == 1 ]]; then
  sqlite3 "$DATABASE_PATH" ".backup '$TMP_DEST'"
elif command -v node >/dev/null 2>&1; then
  DATABASE_PATH="$DATABASE_PATH" DEST="$TMP_DEST" node -e '
    const { createRequire } = require("node:module");
    const path = require("node:path");
    const candidates = [
      process.env.MORROW_SERVER_DIR,
      path.join(process.cwd(), "apps/server"),
      "/app/apps/server",
      path.join(process.cwd(), "packages/db"),
      "/app/packages/db",
      process.cwd(),
    ].filter(Boolean);
    let Database;
    for (const dir of candidates) {
      try {
        Database = createRequire(path.join(dir, "package.json"))("better-sqlite3");
        break;
      } catch {
        // try the next workspace layout
      }
    }
    if (!Database) {
      console.error("backup-cron: better-sqlite3 is not resolvable");
      process.exit(2);
    }
    const db = new Database(process.env.DATABASE_PATH, { readonly: true });
    db.backup(process.env.DEST)
      .then(() => db.close())
      .catch((error) => { console.error(error); process.exit(1); });
  '
else
  echo "backup-cron: need sqlite3 or better-sqlite3 for a WAL-safe backup; refusing a plain cp" >&2
  exit 1
fi
mv "$TMP_DEST" "$DEST"
chmod 600 "$DEST"
sha256sum "$DEST" | awk '{print $1}' > "$DEST.sha256"

# Prune: keep newest $KEEP_DAILY snapshots.
# shellcheck disable=SC2012
ls -1t "$BACKUP_DIR"/morrow-*.db 2>/dev/null | tail -n +"$((KEEP_DAILY + 1))" | while read -r old; do
  rm -f "$old" "$old.sha256"
done

echo "backup-cron: wrote $DEST"

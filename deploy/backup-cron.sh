#!/usr/bin/env bash
# Secondary volume-level SQLite snapshot (stopgap; not the supported path).
# Supported nightly path (§6): the app scheduler runs runBackupNow() daily
# (JSON export + 14 daily / 8 weekly / 6 monthly retention + /api/backup/runs
# ledger). Keep this script only as a secondary crash-consistency snapshot;
# do not rely on it for restore drills (use JSON export → wipe → import).
# Usage: BACKUP_DIR=/data/backups DATABASE_PATH=/data/morrow.db ./deploy/backup-cron.sh
# Cron (optional secondary): 0 3 * * * /opt/morrow/deploy/backup-cron.sh >>/var/log/morrow-backup.log 2>&1
set -euo pipefail

DATABASE_PATH="${DATABASE_PATH:-/data/morrow.db}"
BACKUP_DIR="${BACKUP_DIR:-/data/backups}"
KEEP_DAILY="${KEEP_DAILY:-14}"

mkdir -p "$BACKUP_DIR"

if [[ ! -f "$DATABASE_PATH" ]]; then
  echo "backup-cron: no database at $DATABASE_PATH, nothing to do" >&2
  exit 0
fi

# -wal/-shm safe copy: sqlite3 .backup when the CLI is new enough, else
# better-sqlite3's online backup. Migration 0023 uses unixepoch(...,'subsec')
# (SQLite 3.42+), so an older host CLI cannot safely inspect the schema.
# Never fall back to `cp`: copying only the main file can miss committed WAL
# pages and produce a silently incomplete snapshot.
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="$BACKUP_DIR/morrow-$STAMP.db"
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
  sqlite3 "$DATABASE_PATH" ".backup '$DEST'"
elif command -v node >/dev/null 2>&1; then
  DATABASE_PATH="$DATABASE_PATH" DEST="$DEST" node -e '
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
chmod 600 "$DEST"
sha256sum "$DEST" | awk '{print $1}' > "$DEST.sha256"

# Prune: keep newest $KEEP_DAILY snapshots.
# shellcheck disable=SC2012
ls -1t "$BACKUP_DIR"/morrow-*.db 2>/dev/null | tail -n +"$((KEEP_DAILY + 1))" | while read -r old; do
  rm -f "$old" "$old.sha256"
done

echo "backup-cron: wrote $DEST"

#!/usr/bin/env bash
# Generate 0600 secrets for Morrow v0.1 (plan §8 Setup + §10 Setup step 2).
# Idempotent: fills only empty/missing values in .env, never overwrites set ones.
# Usage: cp .env.example .env && ./deploy/init-env.sh
set -euo pipefail
# Secrets are written incrementally; never create the file world-readable.
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT/.env}"

# Host-side data root. Container paths under /data are mirrored here so
# host-side tools and bind-mount deployments get the same layout. Compose's
# Compose owns the named app-data volume; this script prepares host mirrors.
DATA_ROOT="${MORROW_DATA_DIR:-$ROOT/data}"
case "$DATA_ROOT" in
  /*) ;;
  *) DATA_ROOT="$ROOT/$DATA_ROOT" ;;
esac
DATA_ROOT="${DATA_ROOT%/}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Copying .env.example -> .env"
  cp "$ROOT/.env.example" "$ENV_FILE"
fi
chmod 600 "$ENV_FILE"

rand_hex() { # $1 = bytes
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$1"
  else
    head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

# key => bytes
declare -A SECRETS=(
  [SESSION_SECRET]=32
  [SETUP_TOKEN]=32
  [REMINDERS_MCP_TOKEN]=32
  [READYZ_TOKEN]=32
)

get_val() {
  local key="$1" line raw trimmed value quote out ch i closed
  line="$(grep -E "^${key}=" "$ENV_FILE" | tail -n1 || true)"
  raw="${line#*=}"
  raw="${raw%$'\r'}"
  trimmed="$raw"
  trimmed="${trimmed#"${trimmed%%[![:space:]]*}"}"
  # Match Compose dotenv syntax: unquoted values end at a whitespace-preceded
  # inline `#` comment — including one that starts after leading whitespace
  # (`KEY= # note` is empty). Quoted values (single or double) end at the
  # matching closing quote with a trailing inline comment ignored;
  # double-quoted values unescape backslash escapes while single-quoted values
  # are literal. Trim outer whitespace after parsing. Quoted empty strings
  # count as unset so init-env generates the secret and paths map correctly.
  if [[ ${#trimmed} -ge 1 && ( "${trimmed:0:1}" == '"' || "${trimmed:0:1}" == "'" ) ]]; then
    quote="${trimmed:0:1}"
    out=""
    closed=0
    for (( i = 1; i < ${#trimmed}; i += 1 )); do
      ch="${trimmed:i:1}"
      if [[ "$quote" == '"' && "$ch" == "\\" && $((i + 1)) -lt ${#trimmed} ]]; then
        out+="${trimmed:i+1:1}"
        i=$((i + 1))
        continue
      fi
      if [[ "$ch" == "$quote" ]]; then
        closed=1
        break
      fi
      out+="$ch"
    done
    if [[ "$closed" == 1 ]]; then
      value="$out"
    else
      # Leave an unterminated quote literal rather than silently blanking it.
      value="$quote$out"
    fi
  else
    # Strip comments from the pre-trim value so leading whitespace before `#`
    # is still recognized as the comment introducer.
    if [[ "$raw" =~ [[:space:]]# ]]; then
      value="${raw%%[[:space:]]#*}"
    else
      value="$raw"
    fi
  fi
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

set_val() {
  local key="$1" val="$2" esc
  esc="$(printf '%s' "$val" | sed -e 's/[\/&]/\\&/g')"
  if grep -qE "^${key}=" "$ENV_FILE"; then
    sed -i -E "s|^${key}=.*|${key}=${esc}|" "$ENV_FILE"
  else
    # Terminate an unterminated final line first, else the append glues
    # the new key onto the previous line's value. `tail -c 1` through
    # command substitution yields empty exactly when the file already
    # ends with a newline (trailing newlines are stripped).
    if [[ -s "$ENV_FILE" && -n "$(tail -c 1 "$ENV_FILE")" ]]; then
      printf '\n' >> "$ENV_FILE"
    fi
    printf '%s=%s\n' "$key" "$val" >> "$ENV_FILE"
  fi
}

for key in "${!SECRETS[@]}"; do
  if [[ -z "$(get_val "$key")" ]]; then
    set_val "$key" "$(rand_hex "${SECRETS[$key]}")"
    echo "Generated $key"
  else
    echo "Kept existing $key"
  fi
done

# Map container paths (/data/...) to their host-side equivalents. Absolute
# paths elsewhere are honoured as-is, so a host bind deployment can point
# SECRETS_DIR / BACKUP_DIR at /srv or similar.
host_path() {
  local p="${1%/}"
  case "$p" in
    /data) printf '%s\n' "$DATA_ROOT" ;;
    /data/*) printf '%s%s\n' "$DATA_ROOT" "${p#/data}" ;;
    /*) printf '%s\n' "$p" ;;
    *) printf '%s/%s\n' "$ROOT" "$p" ;;
  esac
}

ensure_dir() {
  install -d -m 0700 "$1"
  chmod 0700 "$1"
}

BACKUP_DIR_VAL="$(get_val BACKUP_DIR)"
SECRETS_DIR_VAL="$(get_val SECRETS_DIR)"
DATABASE_PATH_VAL="$(get_val DATABASE_PATH)"
[[ -n "$DATABASE_PATH_VAL" ]] || DATABASE_PATH_VAL=/data/morrow.db
# Only a missing/empty BACKUP_DIR derives next to DATABASE_PATH (mirroring
# backup-cron.sh / upgrade.sh); an explicit value from .env — including the
# template's /data/backups — is kept, so the Docker flow is unchanged.
if [[ -z "$BACKUP_DIR_VAL" ]]; then
  BACKUP_DIR_VAL="$(dirname "$DATABASE_PATH_VAL")/backups"
fi
[[ -n "$SECRETS_DIR_VAL" ]] || SECRETS_DIR_VAL=/data/secrets

BACKUP_HOST="$(host_path "$BACKUP_DIR_VAL")"
SECRETS_HOST="$(host_path "$SECRETS_DIR_VAL")"

# 0700 directories; secrets stay 0600 in .env.
ensure_dir "$BACKUP_HOST"
ensure_dir "$SECRETS_HOST"

# VAPID keys for Web Push. Generate locally with Node's crypto module so the
# bootstrap never downloads and executes an unpinned npm package while .env is
# open. Never overwrite set values. Push stays off (503) until both keys exist
# and the app restarts over HTTPS (or localhost for dev).
PUB_VAL="$(get_val VAPID_PUBLIC_KEY)"
PRIV_VAL="$(get_val VAPID_PRIVATE_KEY)"
if [[ -z "$PUB_VAL" && -z "$PRIV_VAL" ]]; then
  if ! command -v node >/dev/null 2>&1; then
    echo "FAIL: VAPID keys are empty but node is not installed; install Node 22 or set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY manually (P-256, base64url)." >&2
    exit 1
  fi
  echo "Generating VAPID keys (local P-256)…"
  VAPID_OUT="$(node -e 'const {generateKeyPairSync}=require("node:crypto");const {privateKey}=generateKeyPairSync("ec",{namedCurve:"prime256v1"});const jwk=privateKey.export({format:"jwk"});const pub=Buffer.concat([Buffer.from([4]),Buffer.from(jwk.x,"base64url"),Buffer.from(jwk.y,"base64url")]).toString("base64url");process.stdout.write(pub+"\n"+jwk.d+"\n")' 2>/dev/null || true)"
  PUB="$(printf '%s\n' "$VAPID_OUT" | sed -n '1p' | tr -d '\r' || true)"
  PRIV="$(printf '%s\n' "$VAPID_OUT" | sed -n '2p' | tr -d '\r' || true)"
  if [[ -z "$PUB" || -z "$PRIV" ]]; then
    echo "FAIL: could not generate VAPID keys; set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY manually (P-256, base64url)." >&2
    exit 1
  fi
  set_val "VAPID_PUBLIC_KEY" "$PUB" && echo "Generated VAPID_PUBLIC_KEY"
  set_val "VAPID_PRIVATE_KEY" "$PRIV" && echo "Generated VAPID_PRIVATE_KEY"
elif [[ -z "$PUB_VAL" || -z "$PRIV_VAL" ]]; then
  # Filling only the missing half with a freshly generated key would silently
  # pair unrelated keys and break every push. Refuse and let the operator fix.
  echo "FAIL: VAPID key pair is incomplete; set both keys or blank both." >&2
  exit 1
else
  echo "Kept existing VAPID keys"
fi
# Sane default subject (Apple rejects localhost; use a real mailto:/https:).
if [[ -z "$(get_val VAPID_SUBJECT)" ]]; then
  set_val "VAPID_SUBJECT" "mailto:admin@example.com"
  echo "Set default VAPID_SUBJECT=mailto:admin@example.com (change to your contact)"
fi

chmod 600 "$ENV_FILE"
echo "Prepared host data dirs under $DATA_ROOT (0700 dirs)."
echo "Secrets are 0600 in $ENV_FILE. Next: docker compose up -d --build"

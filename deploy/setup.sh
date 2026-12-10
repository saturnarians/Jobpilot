#!/usr/bin/env bash
# The owner's setup after deploy/init.sh (docs/operations/setup-wizard.md). Asks for what only you can provide, writes
# the settings files, applies them, and proves each part works:
#
#   ./deploy/setup.sh            everything, in order
#   ./deploy/setup.sh legal      your name and privacy contact for /privacy and /terms
#   ./deploy/setup.sh backups    encrypted off-server backups (Cloudflare R2 or any restic repository)
#   ./deploy/setup.sh pings      outside "is it alive?" checks (healthchecks.io)
#   ./deploy/setup.sh alerts     Prometheus + Grafana + Telegram/email alerts
#   ./deploy/setup.sh check      status, backup drill and a test alert, changing nothing
#
# Safe to run again: current values are offered as defaults (press Enter to keep them). Every question can be answered
# with an environment variable of the same name instead, e.g. JOBPILOT_OPERATOR_NAME='Ada Labs Ltd'.
# JOBPILOT_SETUP_NO_APPLY=1 writes the files but starts and tests nothing.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROD="$here/.env.production"
BACKUP_ENV="$here/.env.backup"
MON_ENV="$here/monitoring/.env"
C=(docker compose -f "$here/compose.production.yml" --env-file "$PROD")
M=(docker compose -f "$here/monitoring/compose.yml" --env-file "$MON_ENV")
NO_APPLY=${JOBPILOT_SETUP_NO_APPLY:-}

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
note() { printf '  %s\n' "$*"; }
fail() { printf 'setup: %s\n' "$*" >&2; exit 1; }

# ---- Settings files ------------------------------------------------------------------------------------------------
# Values are written single-quoted when they need it, which Docker Compose and the shell (deploy/monitoring/init.sh
# sources its file) both read literally. A single quote in a value is refused rather than escaped differently for each.

get_env() { # get_env FILE KEY → current value, or empty
  [[ -f "$1" ]] || return 0
  local line
  line=$(grep -E "^$2=" "$1" | tail -1) || return 0
  line=${line#*=}
  case $line in
    \'*) line=${line#\'}; line=${line%%\'*} ;;   # 'quoted': up to the closing quote, so "#" inside is kept
    \"*) line=${line#\"}; line=${line%%\"*} ;;
    *) line=${line%%[[:space:]]#*} ;;            # unquoted: drop an inline comment after whitespace
  esac
  printf '%s' "$line"
}

set_env() { # set_env FILE KEY VALUE: replaces KEY= (or a commented "# KEY=") line, else appends
  local file=$1 key=$2 value=$3 quoted
  [[ "$value" != *"'"* && "$value" != *$'\n'* ]] || fail "$key must not contain a single quote or a newline."
  if [[ "$value" =~ ^[A-Za-z0-9_./:@+=,%-]*$ ]]; then quoted=$value; else quoted="'$value'"; fi
  touch "$file"; chmod 600 "$file"
  KEY="$key" LINE="$key=$quoted" awk '
    BEGIN { done = 0 }
    !done && ($0 ~ "^" ENVIRON["KEY"] "=" || $0 ~ "^# ?" ENVIRON["KEY"] "=") { print ENVIRON["LINE"]; done = 1; next }
    { print }
    END { if (!done) print ENVIRON["LINE"] }' "$file" > "$file.tmp"
  mv "$file.tmp" "$file"; chmod 600 "$file"
}

ask() { # ask VAR "Question" [default] [secret|optional]
  local name=$1 question=$2 default=${3:-} mode=${4:-} value=${!1:-}
  if [[ -z "$value" ]]; then
    if [[ ! -t 0 ]]; then
      [[ -n "$default" || "$mode" == optional ]] || fail "Set $name (no terminal to ask on)."
      value=$default
    elif [[ "$mode" == secret ]]; then
      read -r -s -p "  $question${default:+ [Enter keeps the current one]}: " value; echo; value=${value:-$default}
    else
      read -r -p "  $question${default:+ [$default]}: " value; value=${value:-$default}
    fi
  fi
  [[ -n "$value" || "$mode" == optional ]] || fail "$name is required."
  printf -v "$name" '%s' "$value"
}

confirm() { # confirm "Question" → 0 for yes; non-interactive runs answer with JOBPILOT_SETUP_YES (default yes)
  local answer
  if [[ ! -t 0 ]]; then [[ "${JOBPILOT_SETUP_YES:-yes}" == yes ]]; return; fi
  read -r -p "  $1 [Y/n]: " answer; [[ -z "$answer" || "$answer" =~ ^[Yy] ]]
}

valid_email() { [[ "$1" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]]; }
valid_ping() { [[ -z "$1" || "$1" =~ ^https:// || "$1" =~ ^http://(localhost|127\.|uptime-kuma) ]]; }
random_hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
random_b64() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }

saved_check() { # makes sure a secret shown once really went into a password manager
  if [[ ! -t 0 ]]; then return 0; fi
  local answer=""
  until [[ "$answer" == saved ]]; do read -r -p "  Type 'saved' once it is in your password manager: " answer; done
}

# ---- 1. Legal ------------------------------------------------------------------------------------------------------
setup_legal() {
  bold "1. Who runs this JobPilot (shown on /privacy and /terms)"
  note "Use your registered business name, or your own full name if you operate as an individual."
  ask JOBPILOT_OPERATOR_NAME "Legal name" "$(get_env "$PROD" JOBPILOT_OPERATOR_NAME)"
  JOBPILOT_OPERATOR_NAME=${JOBPILOT_OPERATOR_NAME//\'/’}   # O'Neil → O’Neil (see set_env)
  ask JOBPILOT_PRIVACY_EMAIL "Privacy contact email (a mailbox someone reads)" "$(get_env "$PROD" JOBPILOT_PRIVACY_EMAIL)"
  valid_email "$JOBPILOT_PRIVACY_EMAIL" || fail "JOBPILOT_PRIVACY_EMAIL must be an email address."
  ask JOBPILOT_OPERATOR_ADDRESS "Postal address (optional, recommended for a business)" "$(get_env "$PROD" JOBPILOT_OPERATOR_ADDRESS)" optional
  JOBPILOT_OPERATOR_ADDRESS=${JOBPILOT_OPERATOR_ADDRESS//\'/’}
  note "A Data Protection Officer is required once you process more than 200 people's data in six months (NDPA)."
  ask JOBPILOT_DPO_EMAIL "DPO email (optional for now)" "$(get_env "$PROD" JOBPILOT_DPO_EMAIL)" optional
  [[ -z "$JOBPILOT_DPO_EMAIL" ]] || valid_email "$JOBPILOT_DPO_EMAIL" || fail "JOBPILOT_DPO_EMAIL must be an email address."
  set_env "$PROD" JOBPILOT_OPERATOR_NAME "$JOBPILOT_OPERATOR_NAME"
  set_env "$PROD" JOBPILOT_PRIVACY_EMAIL "$JOBPILOT_PRIVACY_EMAIL"
  set_env "$PROD" JOBPILOT_OPERATOR_ADDRESS "$JOBPILOT_OPERATOR_ADDRESS"
  set_env "$PROD" JOBPILOT_DPO_EMAIL "$JOBPILOT_DPO_EMAIL"
  note "Saved. Have a lawyer review /privacy and /terms before launch (docs/operations/legal.md)."
}

# ---- 2. Backups ----------------------------------------------------------------------------------------------------
setup_backups() {
  bold "2. Encrypted off-server backups (docs/operations/backups.md)"
  local current_repo; current_repo=$(get_env "$BACKUP_ENV" RESTIC_REPOSITORY)
  if [[ -z "${RESTIC_REPOSITORY:-}" && -n "$current_repo" ]] && confirm "Keep the current backup storage ($current_repo)?"; then
    RESTIC_REPOSITORY=$current_repo
  fi
  if [[ -z "${RESTIC_REPOSITORY:-}" ]]; then
    note "Cloudflare R2 is free up to 10 GB, with no download fees. In the Cloudflare dashboard:"
    note "  R2 → Create bucket (e.g. jobpilot-backups) → Manage API tokens → Create token,"
    note "  permission 'Object Read & Write', only this bucket. Your account ID is on the R2 overview page."
    note "(Using something else, e.g. Backblaze B2 or SFTP? Set RESTIC_REPOSITORY=… and run again.)"
    ask R2_ACCOUNT_ID "Cloudflare account ID"
    [[ "$R2_ACCOUNT_ID" =~ ^[0-9a-f]{32}$ ]] || fail "The account ID is 32 characters of 0-9 and a-f."
    ask R2_BUCKET "Bucket name" "jobpilot-backups"
    [[ "$R2_BUCKET" =~ ^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$ ]] || fail "Bucket names are 3-63 lowercase letters, digits and hyphens."
    RESTIC_REPOSITORY="s3:https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com/$R2_BUCKET"
  fi
  if [[ "$RESTIC_REPOSITORY" == s3:* ]]; then
    ask AWS_ACCESS_KEY_ID "Access key ID" "$(get_env "$BACKUP_ENV" AWS_ACCESS_KEY_ID)"
    ask AWS_SECRET_ACCESS_KEY "Secret access key" "$(get_env "$BACKUP_ENV" AWS_SECRET_ACCESS_KEY)" secret
    set_env "$BACKUP_ENV" AWS_ACCESS_KEY_ID "$AWS_ACCESS_KEY_ID"
    set_env "$BACKUP_ENV" AWS_SECRET_ACCESS_KEY "$AWS_SECRET_ACCESS_KEY"
  fi
  set_env "$BACKUP_ENV" RESTIC_REPOSITORY "$RESTIC_REPOSITORY"

  local password; password=$(get_env "$BACKUP_ENV" RESTIC_PASSWORD)
  if [[ -z "$password" ]]; then
    password=${RESTIC_PASSWORD:-$(random_b64 32)}
    set_env "$BACKUP_ENV" RESTIC_PASSWORD "$password"
    if [[ -z "${RESTIC_PASSWORD:-}" ]]; then
      bold "   Backup password: save it in your password manager NOW"
      printf '   %s\n' "$password"
      note "Without it no backup can ever be opened, and nobody can recover it for you."
      saved_check
    fi
  else
    note "Keeping the existing backup password (changing it would lock you out of the existing backups)."
  fi
  local time; time=$(get_env "$BACKUP_ENV" BACKUP_TIME)
  ask BACKUP_TIME "Daily backup time, UTC (02:30 UTC = 03:30 in Lagos)" "${time:-02:30}"
  [[ "$BACKUP_TIME" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || fail "BACKUP_TIME is HH:MM, e.g. 02:30."
  set_env "$BACKUP_ENV" BACKUP_TIME "$BACKUP_TIME"
  local months; months=$(get_env "$BACKUP_ENV" BACKUP_KEEP_MONTHLY); months=${months:-6}
  set_env "$BACKUP_ENV" BACKUP_KEEP_MONTHLY "$months"
  set_env "$PROD" BACKUP_KEEP_MONTHLY "$months"   # the privacy policy states it (the API can't read .env.backup)
  note "Saved to deploy/.env.backup (only the backup container reads it)."
}

# ---- 3. Pings ------------------------------------------------------------------------------------------------------
setup_pings() {
  bold "3. Outside alive-checks: they alert you even if this whole server is down"
  note "At https://healthchecks.io (free, 20 checks), create three checks and connect Telegram or email there:"
  note "  jobpilot-worker     period 1 minute,   grace 5 minutes"
  note "  jobpilot-collector  period 15 minutes, grace 45 minutes"
  note "  jobpilot-backup     period 1 day,      grace 2 hours"
  note "Paste each ping URL (Enter skips one):"
  local name var
  for name in WORKER COLLECTOR BACKUP; do
    var=JOBPILOT_HEARTBEAT_URL_$name
    local file=$PROD; [[ $name == BACKUP ]] && file=$BACKUP_ENV
    ask "$var" "  ${name,,} ping URL" "$(get_env "$file" "$var")" optional
    valid_ping "${!var}" || fail "$var must start with https://"
    set_env "$file" "$var" "${!var}"
  done
}

# ---- 4. Alerts -----------------------------------------------------------------------------------------------------
telegram() { curl -fsS --max-time 15 "https://api.telegram.org/bot$ALERT_TELEGRAM_BOT_TOKEN/$1"; }

setup_alerts() {
  bold "4. Dashboards and alerts (docs/operations/monitoring.md)"
  local token; token=$(get_env "$PROD" JOBPILOT_METRICS_TOKEN)
  if [[ ${#token} -lt 32 ]]; then token=$(random_hex 32); set_env "$PROD" JOBPILOT_METRICS_TOKEN "$token"; fi
  set_env "$MON_ENV" JOBPILOT_METRICS_TOKEN "$token"      # the same token on both sides
  local grafana; grafana=$(get_env "$MON_ENV" GRAFANA_ADMIN_PASSWORD)
  local user; user=$(get_env "$MON_ENV" GRAFANA_ADMIN_USER)
  set_env "$MON_ENV" GRAFANA_ADMIN_USER "${user:-admin}"
  if [[ ${#grafana} -lt 12 ]]; then
    grafana=$(random_b64 18)
    set_env "$MON_ENV" GRAFANA_ADMIN_PASSWORD "$grafana"
    bold "   Grafana password (user 'admin'): save it in your password manager"
    printf '   %s\n' "$grafana"
    saved_check
  fi

  note "Telegram alerts: in Telegram, message @BotFather, send /newbot, and copy the token it gives you."
  ask ALERT_TELEGRAM_BOT_TOKEN "Bot token (Enter to skip Telegram)" "$(get_env "$MON_ENV" ALERT_TELEGRAM_BOT_TOKEN)" optional
  if [[ -n "$ALERT_TELEGRAM_BOT_TOKEN" ]]; then
    [[ "$ALERT_TELEGRAM_BOT_TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]{20,}$ ]] || fail "That doesn't look like a bot token (digits:letters)."
    local bot; bot=$(telegram getMe | grep -o '"username":"[^"]*"' | cut -d'"' -f4) || fail "Telegram didn't accept the token (or this server can't reach api.telegram.org)."
    note "Bot @$bot is valid."
    local chat; chat=${ALERT_TELEGRAM_CHAT_ID:-$(get_env "$MON_ENV" ALERT_TELEGRAM_CHAT_ID)}
    if [[ -z "$chat" ]]; then
      note "Now open Telegram, find @$bot and send it any message (or add it to a group and say hi there)."
      local tries=0
      until [[ -n "$chat" || $tries -ge 30 ]]; do
        chat=$(telegram getUpdates | grep -o '"chat":{"id":-\{0,1\}[0-9]*' | tail -1 | grep -o -- '-\{0,1\}[0-9]*$' || true)
        [[ -n "$chat" ]] || { sleep 4; tries=$((tries + 1)); }
      done
      [[ -n "$chat" ]] || fail "No message reached @$bot within 2 minutes. Send it a message and run ./deploy/setup.sh alerts again."
      note "Found your chat ($chat)."
    fi
    set_env "$MON_ENV" ALERT_TELEGRAM_BOT_TOKEN "$ALERT_TELEGRAM_BOT_TOKEN"
    set_env "$MON_ENV" ALERT_TELEGRAM_CHAT_ID "$chat"
  fi
  ask ALERT_EMAIL_TO "Also email alerts to (Enter to skip)" "$(get_env "$MON_ENV" ALERT_EMAIL_TO)" optional
  if [[ -n "$ALERT_EMAIL_TO" ]]; then
    valid_email "$ALERT_EMAIL_TO" || fail "ALERT_EMAIL_TO must be an email address."
    note "Using the same SMTP account as JobPilot's own emails."
    set_env "$MON_ENV" ALERT_EMAIL_TO "$ALERT_EMAIL_TO"
    set_env "$MON_ENV" ALERT_EMAIL_FROM "$(get_env "$PROD" EMAIL_FROM)"
    set_env "$MON_ENV" ALERT_SMTP_HOST "$(get_env "$PROD" SMTP_HOST)"
    set_env "$MON_ENV" ALERT_SMTP_PORT "$(get_env "$PROD" SMTP_PORT)"
    set_env "$MON_ENV" ALERT_SMTP_USER "$(get_env "$PROD" SMTP_USER)"
    set_env "$MON_ENV" ALERT_SMTP_PASSWORD "$(get_env "$PROD" SMTP_PASSWORD)"
  fi
  [[ -n "$ALERT_TELEGRAM_BOT_TOKEN$ALERT_EMAIL_TO" ]] || note "No alert channel set: alerts will only show in Alertmanager (127.0.0.1:9093)."
  local network; network=$(get_env "$MON_ENV" JOBPILOT_NETWORK)
  set_env "$MON_ENV" JOBPILOT_NETWORK "${network:-jobpilot-production_default}"
  sh "$here/monitoring/init.sh" "$MON_ENV" >/dev/null
  note "Saved to deploy/monitoring/.env; Alertmanager config generated."
}

# ---- 5. Apply and prove ----------------------------------------------------------------------------------------------
api_status() { "${C[@]}" exec -T api node --experimental-strip-types apps/admin-cli/src/main.ts status; }

wait_ready() {
  local tries=0
  until "${C[@]}" exec -T api node -e "fetch('http://127.0.0.1:3000/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" 2>/dev/null; do
    tries=$((tries + 1)); [[ $tries -lt 60 ]] || fail "The API didn't become ready in 2 minutes: ${C[*]} logs --tail 50 api"
    sleep 2
  done
}

test_alert() {
  local tries=0
  until curl -fsS --max-time 3 http://127.0.0.1:9093/-/ready >/dev/null 2>&1; do
    tries=$((tries + 1)); [[ $tries -lt 30 ]] || { note "Alertmanager isn't answering yet; skipping the test alert."; return 0; }
    sleep 2
  done
  local now ends
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ); ends=$(date -u -d '+5 minutes' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v+5M +%Y-%m-%dT%H:%M:%SZ)
  curl -fsS --max-time 10 -X POST -H 'content-type: application/json' http://127.0.0.1:9093/api/v2/alerts -d "[{
    \"labels\": {\"alertname\": \"JobPilotSetupTest\", \"severity\": \"warning\"},
    \"annotations\": {\"summary\": \"JobPilot alerts are connected. This is a test from setup.sh.\", \"action\": \"Nothing to do. It resolves by itself in 5 minutes.\"},
    \"startsAt\": \"$now\", \"endsAt\": \"$ends\"}]" >/dev/null && note "Test alert sent through Prometheus' Alertmanager: it should reach Telegram/email within a minute."
}

apply_all() {
  [[ -z "$NO_APPLY" ]] || { bold "Files written; JOBPILOT_SETUP_NO_APPLY is set, so nothing was started."; return 0; }
  bold "5. Applying and checking"
  note "Restarting JobPilot with the new settings…"
  "${C[@]}" up -d --build >/dev/null
  wait_ready
  if [[ -n "$(get_env "$BACKUP_ENV" RESTIC_REPOSITORY)" ]]; then
    note "Running the first backup now (the first one uploads everything, so it can take a few minutes)…"
    local out
    out=$("${C[@]}" run --rm backup now 2>&1) || fail "The first backup failed: $(printf '%s' "$out" | tail -1). Check the keys in deploy/.env.backup, then: ./deploy/setup.sh backups"
    note "$(printf '%s' "$out" | tail -1)"
    note "Restoring it to a scratch folder to prove it works (the drill)…"
    out=$("${C[@]}" run --rm backup drill 2>&1) || fail "The restore drill failed: $(printf '%s' "$out" | tail -1)"
    note "$(printf '%s' "$out" | tail -1)"
  fi
  if [[ -f "$MON_ENV" ]]; then
    note "Starting Prometheus, Alertmanager and Grafana…"
    "${M[@]}" up -d >/dev/null
    test_alert
  fi
}

check_all() {
  bold "Status"
  api_status || true
  if [[ -n "$(get_env "$BACKUP_ENV" RESTIC_REPOSITORY)" ]]; then bold "Backup drill"; "${C[@]}" run --rm backup drill | tail -1; fi
  if [[ -f "$MON_ENV" ]]; then bold "Test alert"; test_alert; fi
}

summary() {
  bold "Done. What's set up"
  note "Legal:    $(get_env "$PROD" JOBPILOT_OPERATOR_NAME || true) · $(get_env "$PROD" JOBPILOT_PRIVACY_EMAIL || true)"
  note "Backups:  $(get_env "$BACKUP_ENV" RESTIC_REPOSITORY || echo 'not set') daily at $(get_env "$BACKUP_ENV" BACKUP_TIME || echo '-') UTC"
  local pings=0 name
  for name in WORKER COLLECTOR; do [[ -n "$(get_env "$PROD" "JOBPILOT_HEARTBEAT_URL_$name")" ]] && pings=$((pings + 1)); done
  [[ -n "$(get_env "$BACKUP_ENV" JOBPILOT_HEARTBEAT_URL_BACKUP)" ]] && pings=$((pings + 1))
  note "Pings:    $pings of 3 alive-checks"
  note "Alerts:   $([[ -n "$(get_env "$MON_ENV" ALERT_TELEGRAM_CHAT_ID)" ]] && echo 'Telegram ')$([[ -n "$(get_env "$MON_ENV" ALERT_EMAIL_TO)" ]] && echo 'email')"
  note "Grafana:  ssh -L 3300:127.0.0.1:3300 you@this-server, then http://localhost:3300 (user admin)"
  bold "Keep in your password manager"
  note "deploy/.env.production (includes JOBPILOT_DATA_ENCRYPTION_KEY) and deploy/.env.backup (RESTIC_PASSWORD)."
  note "They are not in the backups, on purpose. Without them a restore is impossible."
  bold "Still yours to do"
  note "A lawyer's review of /privacy and /terms · NDPC registration above 200 users (docs/operations/legal.md)"
}

main() {
  [[ -f "$PROD" ]] || fail "deploy/.env.production doesn't exist yet: run ./deploy/init.sh first."
  if [[ -z "$NO_APPLY" ]]; then command -v docker >/dev/null || fail "Docker isn't installed (docs/operations/deploy-without-domain.md)."; fi
  case "${1:-all}" in
    all) setup_legal; setup_backups; setup_pings; setup_alerts; apply_all; summary ;;
    legal) setup_legal; apply_all ;;
    backups) setup_backups; apply_all ;;
    pings) setup_pings; apply_all ;;
    alerts) setup_alerts; apply_all ;;
    check) check_all ;;
    *) fail "usage: ./deploy/setup.sh [all|legal|backups|pings|alerts|check]" ;;
  esac
}

main "$@"

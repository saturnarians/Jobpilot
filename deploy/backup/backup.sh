#!/bin/sh
# JobPilot backups (docs/operations/backups.md): the SQLite database and the CV files, encrypted by restic and
# stored off this server (Cloudflare R2, Backblaze B2, any S3, or another machine over SFTP).
#
#   backup.sh            run daily at BACKUP_TIME (UTC), forever (the container's default)
#   backup.sh now        one backup now; exit 0 on success
#   backup.sh snapshots  list stored backups
#   backup.sh next-run   seconds until the next scheduled backup
#   backup.sh drill      restore the latest backup to a scratch folder and prove it is usable (does not touch live data)
#   backup.sh restore [snapshot]   restore into /staging/restore for a real recovery (then follow the doc)
#
# What is NOT in the backup, on purpose: the env files (JOBPILOT_DATA_ENCRYPTION_KEY, RESTIC_PASSWORD, keys).
# Keep those in your password manager: without RESTIC_PASSWORD the backups can't be opened, and without the
# data key the encrypted answers inside the database can't be read.
set -eu

DB="${JOBPILOT_DB_PATH:-/data/jobpilot.sqlite}"
CV_DIR="${CV_DIR:-/cvs}"
STAGING="${BACKUP_STAGING_DIR:-/staging}"
HOST_TAG="jobpilot"

log() { printf '{"time":"%s","level":"%s","event":"%s"%s}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" "${3:+,$3}"; }
die() { log error "$1" "\"detail\":\"$2\""; exit 1; }

configured() { [ -n "${RESTIC_REPOSITORY:-}" ] && { [ -n "${RESTIC_PASSWORD:-}" ] || [ -n "${RESTIC_PASSWORD_FILE:-}" ]; }; }

ensure_repository() {
  # `cat config` succeeds only for an initialised repository; init refuses to overwrite one, so this is safe to retry.
  if ! restic cat config >/dev/null 2>&1; then
    log info backup_repository_init
    restic init >/dev/null || die backup_failed "could not open or create the repository (check RESTIC_REPOSITORY and keys)"
  fi
}

record_heartbeat() {
  # Read by the status report and the JobPilotBackupMissing alert. Best effort: the backup itself already succeeded.
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  sqlite3 -cmd ".timeout 5000" "$DB" "INSERT INTO service_heartbeats (service, instance, started_at, last_seen_at, details_json)
    VALUES ('backup', 'backup-container', '$now', '$now', '{\"snapshot\":\"$1\",\"cvFiles\":$2}')
    ON CONFLICT (service) DO UPDATE SET started_at = excluded.started_at, last_seen_at = excluded.last_seen_at,
    details_json = excluded.details_json;" 2>/dev/null || log warn backup_heartbeat_not_recorded
  case "${JOBPILOT_HEARTBEAT_URL_BACKUP:-}" in
    https://*|http://localhost*|http://127.*|http://uptime-kuma*) wget -q -T 10 -O /dev/null "$JOBPILOT_HEARTBEAT_URL_BACKUP" || log warn backup_ping_failed ;;
    "") ;;
    *) log warn backup_ping_skipped "\"detail\":\"JOBPILOT_HEARTBEAT_URL_BACKUP must be https\"" ;;
  esac
}

run_backup() {
  configured || die backup_not_configured "set RESTIC_REPOSITORY and RESTIC_PASSWORD in deploy/.env.backup"
  [ -f "$DB" ] || die backup_failed "database not found at $DB"
  ensure_repository
  started=$(date +%s)
  rm -rf "$STAGING/current" && mkdir -p "$STAGING/current"
  # SQLite's online backup API: a consistent copy while the API and worker keep writing (safe with WAL).
  sqlite3 -cmd ".timeout 10000" "$DB" ".backup '$STAGING/current/jobpilot.sqlite'" || die backup_failed "database snapshot failed"
  check=$(sqlite3 "$STAGING/current/jobpilot.sqlite" "PRAGMA integrity_check;" 2>&1 | head -1)
  [ "$check" = "ok" ] || die backup_failed "snapshot failed its integrity check: $check"
  cv_files=$(find "$CV_DIR" -type f 2>/dev/null | wc -l | tr -d ' ')
  # Both in one snapshot, so the database and the CV files always match each other.
  output=$(restic backup --host "$HOST_TAG" --tag jobpilot --json --quiet "$STAGING/current" "$CV_DIR" 2>&1) || die backup_failed "restic backup failed: $(printf '%s' "$output" | tail -c 300 | tr '"\n' "' ")"
  snapshot=$(printf '%s' "$output" | grep -o '"snapshot_id":"[0-9a-f]*"' | tail -1 | cut -d'"' -f4)
  rm -rf "$STAGING/current"
  # Keep 7 daily, 4 weekly and 6 monthly copies (adjustable), and free the space of older ones.
  restic forget --host "$HOST_TAG" --tag jobpilot --keep-daily "${BACKUP_KEEP_DAILY:-7}" --keep-weekly "${BACKUP_KEEP_WEEKLY:-4}" \
    --keep-monthly "${BACKUP_KEEP_MONTHLY:-6}" --prune --quiet >/dev/null || log warn backup_prune_failed
  # Once a week, re-read a slice of the stored data to catch corruption at the storage provider.
  if [ "$(date -u +%u)" = "7" ]; then restic check --read-data-subset=1/10 --quiet >/dev/null || die backup_failed "repository check found a problem"; fi
  record_heartbeat "${snapshot:-unknown}" "$cv_files"
  log info backup_done "\"snapshot\":\"${snapshot:-unknown}\",\"cvFiles\":$cv_files,\"seconds\":$(( $(date +%s) - started ))"
}

drill() {
  configured || die drill_failed "backups are not configured"
  target="$STAGING/drill"
  rm -rf "$target" && mkdir -p "$target"
  restic restore latest --host "$HOST_TAG" --target "$target" --quiet || die drill_failed "restore failed"
  restored_db="$target$STAGING/current/jobpilot.sqlite"
  [ -f "$restored_db" ] || die drill_failed "no database in the latest backup"
  check=$(sqlite3 "$restored_db" "PRAGMA integrity_check;" | head -1)
  [ "$check" = "ok" ] || die drill_failed "restored database failed its integrity check: $check"
  users=$(sqlite3 "$restored_db" "SELECT COUNT(*) FROM users;")
  documents=$(sqlite3 "$restored_db" "SELECT COUNT(*) FROM cv_documents;")
  files=$(find "$target$CV_DIR" -type f 2>/dev/null | wc -l | tr -d ' ')
  # Every CV the restored database knows about must be among the restored files.
  missing=0
  for key in $(sqlite3 "$restored_db" "SELECT storage_key FROM cv_documents;"); do
    [ -f "$target$CV_DIR/$key" ] || missing=$((missing + 1))
  done
  rm -rf "$target"
  [ "$missing" -eq 0 ] || die drill_failed "$missing CV file(s) listed in the database are missing from the backup"
  log info drill_passed "\"users\":$users,\"cvDocuments\":$documents,\"cvFiles\":$files"
}

restore() {
  configured || die restore_failed "backups are not configured"
  target="$STAGING/restore"
  rm -rf "$target" && mkdir -p "$target"
  restic restore "${1:-latest}" --host "$HOST_TAG" --target "$target" --quiet || die restore_failed "restore failed"
  db="$target$STAGING/current/jobpilot.sqlite"
  [ "$(sqlite3 "$db" "PRAGMA integrity_check;" | head -1)" = "ok" ] || die restore_failed "restored database failed its integrity check"
  log info restore_ready "\"database\":\"$db\",\"cvs\":\"$target$CV_DIR\",\"next\":\"docs/operations/backups.md#restore\""
}

seconds_until() {
  # Seconds until the next HH:MM UTC; 24 h if the time can't be parsed.
  now=$(date -u +%s)
  target=$(date -u -d "$(date -u +%Y-%m-%d) $1" +%s 2>/dev/null) || { echo 86400; return; }
  [ "$target" -gt "$now" ] || target=$((target + 86400))
  echo $((target - now))
}

case "${1:-loop}" in
  now) run_backup ;;
  snapshots) restic snapshots --host "$HOST_TAG" ;;
  next-run) seconds_until "${BACKUP_TIME:-02:30}" ;;
  drill) drill ;;
  restore) restore "${2:-latest}" ;;
  loop)
    while ! configured; do
      log warn backup_not_configured "\"detail\":\"create deploy/.env.backup (deploy/backup/.env.backup.example); checking again in 1 h\""
      sleep 3600
    done
    while true; do
      wait_s=$(seconds_until "${BACKUP_TIME:-02:30}")
      log info backup_scheduled "\"inSeconds\":$wait_s"
      sleep "$wait_s"
      # A failed run is logged and retried the next day; the missing heartbeat raises the alert meanwhile.
      ( run_backup ) || true
    done ;;
  *) echo "usage: backup.sh [now|snapshots|next-run|drill|restore [snapshot]]" >&2; exit 2 ;;
esac

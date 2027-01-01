# Backups and restore

A daily, encrypted, off-server copy of everything you can't recreate: the **database** (PostgreSQL via `pg_dump`; an install still on SQLite via SQLite's backup API) and the **CV files**, in one snapshot so they always match. Tool: [restic](https://restic.net) (open source; encrypts and deduplicates, so daily copies cost little space). Runs as the `backup` service in `deploy/compose.production.yml`.

**Cheapest good option:** Cloudflare R2. Free up to 10 GB per month with no download (egress) fees, so a restore costs nothing. Backblaze B2, any S3-compatible storage, or another machine over SFTP also work.

## What is and isn't backed up

| Backed up | Not backed up (keep in your password manager) |
|---|---|
| Database (`pg_dump --format=custom`: one consistent snapshot while the app runs, read back with `pg_restore --list` before upload; on SQLite, the backup API plus an integrity check) | `deploy/.env.production` (includes `JOBPILOT_DATA_ENCRYPTION_KEY`) |
| CV files | `deploy/.env.backup` (`RESTIC_PASSWORD`, storage keys) |
| | Caddy certificates (re-issued automatically) |

The encryption key is kept out of the backup on purpose: someone who gets the backup can't read the encrypted answers inside it. **But you need both** to recover: without `RESTIC_PASSWORD` the backups can't be opened, and without the data key the encrypted answers can't be read. Nobody can recover either one for you.

## Set up (10 minutes)

1. **Storage:** Cloudflare dashboard → R2 → create a bucket `jobpilot-backups`. Then **Manage API tokens** → create a token with *Object Read & Write* on that bucket only. Copy the access key id, the secret and your account id.
2. **Config:**
   ```bash
   cp deploy/backup/.env.backup.example deploy/.env.backup
   chmod 600 deploy/.env.backup
   $EDITOR deploy/.env.backup        # repository URL, keys, RESTIC_PASSWORD=$(openssl rand -base64 32)
   ```
   Put `RESTIC_PASSWORD` in your password manager **now**.
3. **Start, and run one backup immediately:**
   ```bash
   C="docker compose -f deploy/compose.production.yml --env-file deploy/.env.production"
   $C up -d --build backup
   $C run --rm backup now          # {"event":"backup_done","snapshot":"…","cvFiles":12,…}
   $C run --rm backup snapshots
   $C run --rm backup next-run     # seconds until the daily run (BACKUP_TIME, UTC)
   ```
4. **Alert if backups stop:** create a healthchecks.io check (period 1 day, grace 2 hours) and put its URL in `JOBPILOT_HEARTBEAT_URL_BACKUP` in `deploy/.env.backup`. The `JobPilotBackupMissing` alert and `pnpm admin status` also watch it.

**Why a separate env file?** The storage keys never reach the API or the worker. If the app were compromised, the attacker couldn't use them to delete your backups. (A stronger step: R2/B2 bucket lock or object lock, so even the backup key can't delete recent copies. Worth turning on once you have paying users.)

Retention: 7 daily, 4 weekly, 6 monthly (`BACKUP_KEEP_*`). Every Sunday the run also re-reads a tenth of the stored data to catch corruption at the provider.

## Practise a restore (monthly, 2 minutes)

```bash
$C run --rm backup drill
# {"event":"drill_passed","users":41,"cvDocuments":37,"cvFiles":37}
```

The drill restores the latest backup to a scratch folder, checks the database's integrity, and checks that every CV the database lists is in the backup. It doesn't touch live data. A backup you've never restored is a hope, not a backup.

## Restore for real

```bash
C="docker compose -f deploy/compose.production.yml --env-file deploy/.env.production"
$C run --rm backup restore            # or: restore <snapshot-id> from `snapshots`
$C stop api worker worker-ai worker-browser collector   # nothing may write while you swap the data

# PostgreSQL: load the dump into a new database, then swap names. The old one is kept as jobpilot_before_restore.
$C run --rm --entrypoint sh backup -c 'set -e
  ADMIN="${DATABASE_URL%/*}/postgres"
  psql "$ADMIN" -c "CREATE DATABASE jobpilot_restored"
  pg_restore --no-owner --no-privileges --exit-on-error -d "${DATABASE_URL%/*}/jobpilot_restored" /staging/restore/staging/current/jobpilot.pgdump
  psql "$ADMIN" -c "ALTER DATABASE jobpilot RENAME TO jobpilot_before_restore" -c "ALTER DATABASE jobpilot_restored RENAME TO jobpilot"'
# Once the app checks out: psql … -c "DROP DATABASE jobpilot_before_restore"

# CV files (and, on an install still on SQLite, the database file) go into the live volumes as uid 1000.
# On PostgreSQL leave out the three jobpilot.sqlite lines.
docker run --rm --user 1000:1000 \
  -v jobpilot-production_backup_staging:/staging \
  -v jobpilot-production_jobpilot_data:/data \
  -v jobpilot-production_jobpilot_cvs:/cvs \
  alpine sh -c 'set -e
    mv /data/jobpilot.sqlite /data/jobpilot.sqlite.before-restore
    rm -f /data/jobpilot.sqlite-wal /data/jobpilot.sqlite-shm
    cp /staging/restore/staging/current/jobpilot.sqlite /data/jobpilot.sqlite
    cp -a /staging/restore/cvs/. /cvs/'

$C up -d
$C exec api node --experimental-strip-types apps/admin-cli/src/main.ts status
```

On a **new server**: install Docker, clone the repo, restore `deploy/.env.production` and `deploy/.env.backup` from your password manager, run `$C up -d --build api` once (it creates the volumes), then follow the steps above.

Recovery point: up to 24 hours of data can be lost (daily backups). For less, set `BACKUP_TIME` and run `backup now` more often from a timer. Each run is incremental.

## Tested

The `scanner-and-backups` workflow builds this image and, as the same non-root user with a read-only filesystem: backs up twice, checks the schedule, runs the drill (SQLite; the PostgreSQL path — dump, drill into a scratch database that is then dropped, heartbeat — was run against PostgreSQL 18 with pgvector), restores, compares the CV files byte for byte, and confirms that a CV missing from the backup fails the drill.

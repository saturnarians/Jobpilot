# JobPilot Production Runbook (release gate draft)

## Current deployment posture

**Not approved for public production yet.** The accepted initial deployment model is one JobPilot API instance plus a separate Instant Apply worker process on the same host, both using SQLite on private persistent local storage. This is a deliberate single-host architecture, not a multi-instance or multi-host design. Do not run multiple API replicas against the same SQLite file, put the database on a network filesystem, or deploy it on ephemeral storage. Production startup must use the supported native SQLite driver; the built-in SQLite fallback is for local tests only.

## Required configuration

- `NODE_ENV=production`
- `APP_ORIGIN` set to the exact HTTPS browser origin
- Email: `SMTP_HOST`/`SMTP_USER`/`SMTP_PASSWORD`/`EMAIL_FROM` (docs/operations/email.md) or `EMAIL_DELIVERY_URL`/`EMAIL_DELIVERY_TOKEN`, from a secret store or the owner-only `deploy/.env.production`
- `JOBPILOT_DATA_ENCRYPTION_KEY` (required; startup fails without it)
- `JOBPILOT_TRUST_PROXY=1` only behind a same-host reverse proxy with the API port unpublished
- Reference stack: `deploy/compose.production.yml` (docs/operations/deploy-without-domain.md)
- `CV_STORAGE_DIR` absolute private path; never a public/static directory
- `JOBPILOT_DB_PATH` points to a durable, private persistent local volume; the single API process and same-host worker must use this exact path; only one API instance may serve application traffic
- `JOBPILOT_ADMIN_TOKEN` configured only in a secret manager if source health is needed
- Source-specific collector settings reviewed and injected outside Git; keep source disabled until permission, terms, attribution, quota, and retention are approved

Never echo secret values into logs, bug reports, shell history, or CI output. Rotate exposed secrets and invalidate sessions if session-signing/storage credentials are ever introduced.

## Runtime process model

Run the API and worker as two supervised processes on the same host. Both must receive the same JOBPILOT_DB_PATH, NODE_ENV, native SQLite driver configuration and storage permissions. Start the API with pnpm start; start the worker with pnpm worker. Keep one API replica. The worker polls the durable outbox and uses lease ownership, bounded retries and dead-letter state. On deployment, stop accepting new API traffic, allow the worker to finish its current bounded extraction, send SIGTERM, and wait for clean exit before host shutdown. If the worker is killed, its lease expires and a later worker process can reclaim the item. Never run the worker on another host while using SQLite.

Before public production, add process supervision, worker liveness/queue-age alerts, measured concurrency limits and a restore drill that includes the SQLite database and associated private files. This M4.3 implementation alone does not prove those operational controls.

Monitoring now covers worker liveness (heartbeats and per-loop progress), queue age, stuck and failed work, module status, backups and alerts: see [monitoring.md](monitoring.md). The worker stops within about 2 seconds of SIGTERM. Scaling guidance: [scaling.md](scaling.md).

## Release gates

1. Keep the initial deployment to one API instance and one same-host worker process using one SQLite database file on persistent local block storage. Enable and verify WAL mode, configure a bounded busy timeout, keep write transactions short, and never share the database over a network filesystem or another host. Revisit PostgreSQL before introducing multiple API instances or multi-host workers.
2. Run `pnpm install --frozen-lockfile` from a clean checkout and run `pnpm test:all`. Lockfile must be committed.
3. Validate real email provider delivery, retries, domain authentication, suppression, and monitoring.
4. Validate real ClamAV scanning with maintained signatures and safe clean/infected fixtures. Production must fail closed on scanner errors.
5. Run production-mode startup tests for CSRF origin checks, Secure cookies, cookie renewal/logout, and proxy headers.
6. Configure centralized redacted logs, metrics, alerting, quota budgets, abuse controls, and a documented incident contact.
7. Perform a database backup and restore drill against the selected production database and private object storage. Set RPO/RTO and prove them with timestamps.
8. Run dependency/license/security scans, external penetration testing, accessibility checks, and load tests at agreed traffic profiles.
9. Verify account deletion, data export, job retention, CV deletion, backups expiry, and incident response against applicable law and provider contracts.
10. Complete human launch review; this runbook alone is not launch authorization.

## Backup/restore local check

For a local SQLite database only:

```bash
node scripts/backup-restore-check.mjs ./.data/jobpilot.sqlite /secure/path/jobpilot-backup.sqlite
```

The script creates a SQLite snapshot with `VACUUM INTO`, checks SQLite integrity, copies the snapshot to a temporary restore location, and verifies the restored copy. It does **not** validate encryption at rest, off-site durability, access control, production RPO/RTO, or CV-file backup consistency. Back up the database and associated private files using a coordinated, documented procedure.

## Incident response outline

1. Assign incident lead; record start time and affected systems.
2. Contain: disable affected source integrations, revoke compromised sessions/tokens, and block abusive traffic without deleting forensic records.
3. Preserve redacted logs and audit events; do not capture passwords, session cookies, CV contents, or provider secrets.
4. Determine affected tenants/users and notify the responsible privacy/security contact.
5. Recover from a verified backup; validate integrity and user/tenant boundaries before reopening writes.
6. Document cause, impact, corrective action, owner, and due date; test the corrective control.

## Operational SLOs to agree before launch

No production SLO is claimed yet. Define targets for API availability/latency, collector freshness, email delivery, CV scan time, persisted-job recovery, SQLite busy/lock rates, backup RPO/RTO, and incident response. Alert thresholds must be tied to measured baselines rather than invented from this local build.

## Admin access

- Make the first admin after the first sign-up: `docker compose exec api node --experimental-strip-types apps/admin-cli/src/main.ts users role you@example.com SUPERADMIN`.
- Suspend, comp plans, export or delete users with the same CLI; see docs/operations/admin-cli.md. Every change is in `admin_audit_log`.

# SQLite to PostgreSQL migration plan

This is the migration plan and current implementation boundary. M4.1 adds a Dockerized PostgreSQL 18 foundation, a version-12 baseline schema, and an asynchronous Postgres.js adapter primitive. The HTTP API remains SQLite-backed until M4.2 ports all services and handlers.

1. **M4.1 (foundation):** run PostgreSQL 18 in Docker, apply the baseline schema derived from SQLite migrations 001–012, and establish an async Postgres.js connection/transaction primitive. The local API is not switched yet.
2. **M4.2a (port foundation):** define the async DatabasePort contract and implement it in PostgreSQL and SQLite adapters. This contract and both adapter primitives are now present; SQLite transaction serialization is covered by unit tests.
3. **M4.2b (application migration):** convert identity, sessions, rate limits, profile facts, CV metadata, applications, idempotency, jobs, saved jobs, generated materials and API handlers to await the port. ApplicationService, ExecutionSettingsService, AuthService, ExtensionAuthService, CV metadata persistence, OutcomeService and CandidateProfileService and rate-limit consumption are migrated; InstantApplyService and remaining direct API SQL are still outstanding.
4. Wire the PostgreSQL adapter into application composition using parameterized queries and transactions; preserve unique constraints for normalized email, `(user_id, tenant_id, job_id)`, and scoped idempotency keys.
5. Convert SQLite-specific constructs (`INSERT OR IGNORE`, `PRAGMA`, `AUTOINCREMENT`, SQLite date/text assumptions) to PostgreSQL equivalents and use UTC `timestamptz` where appropriate.
6. Add explicit migration versioning and forward-only migrations; test migration from a representative SQLite fixture and an empty PostgreSQL database.
7. Use transaction-safe rate limits and idempotency under concurrent requests. Add row-level tenant scoping in repository queries; optionally add PostgreSQL RLS as defense in depth after testing connection-pool context handling.
8. Export data with a consistent snapshot; import users/tenants first, then dependent rows in FK order. Validate row counts, foreign keys, owner/tenant consistency, and hashes before switching traffic.
9. Freeze writes or dual-write with a reviewed reconciliation strategy during cutover; do not improvise dual writes. Keep a rollback window and test the rollback path before launch.
10. Move CV bytes to private object storage with short-lived signed URLs, malware scan state, lifecycle retention, and deletion/backup-expiry controls. Database backup alone does not back up CV bytes.
11. Run load/concurrency tests, restore drills, and a security review against the target provider before production approval.

Open decision: select a PostgreSQL provider only after checking free-tier terms, commercial use, sleeping/compute limits, backups, egress, region, data residency, and expected load. Do not assume a free tier is permanent or production-suitable.


## Current implementation boundary

- `docker-compose.yml` starts PostgreSQL 18 with a named volume and loopback-only port binding.
- `packages/persistence/postgres/001_baseline.sql` contains the final schema through SQLite migration 012. It is a fresh-database baseline, not a data migration from an existing SQLite file.
- `packages/persistence/src/database-port.ts` defines the shared async query/execute/transaction contract.
- `packages/persistence/src/postgres-database.ts` implements the contract using Postgres.js 4.1.1.
- `SqliteStore` implements the same contract with serialized transactions so existing SQLite tests remain safe during the service migration.
- `scripts/migrate-postgres.mjs` applies the baseline once and checks schema migration version 12.
- ApplicationService and ExecutionSettingsService now use the async port and API handlers await them. Remaining job/saved-job/generated-material and requirement-answer SQL in the API still uses the synchronous SQLite store. The Instant Apply outbox worker remains process-local until M4.3. CV bytes remain local filesystem objects until the private object-storage phase. M4.2b must remove that coupling before PostgreSQL can become the active application store.

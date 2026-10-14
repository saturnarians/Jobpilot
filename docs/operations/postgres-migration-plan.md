# SQLite to PostgreSQL migration plan

This is a reviewed migration plan, not a claim that a production PostgreSQL adapter already exists.

1. Introduce a persistence interface for identity, sessions, rate limits, profile facts, CV metadata, applications, idempotency, jobs, saved jobs, and generated materials.
2. Implement a PostgreSQL adapter using parameterized queries and transactions; preserve unique constraints for normalized email, `(user_id, tenant_id, job_id)`, and scoped idempotency keys.
3. Convert SQLite-specific constructs (`INSERT OR IGNORE`, `PRAGMA`, `AUTOINCREMENT`, SQLite date/text assumptions) to PostgreSQL equivalents and use UTC `timestamptz` where appropriate.
4. Add explicit migration versioning and forward-only migrations; test migration from a representative SQLite fixture and an empty PostgreSQL database.
5. Use transaction-safe rate limits and idempotency under concurrent requests. Add row-level tenant scoping in repository queries; optionally add PostgreSQL RLS as defense in depth after testing connection-pool context handling.
6. Export data with a consistent snapshot; import users/tenants first, then dependent rows in FK order. Validate row counts, foreign keys, owner/tenant consistency, and hashes before switching traffic.
7. Freeze writes or dual-write with a reviewed reconciliation strategy during cutover; do not improvise dual writes. Keep a rollback window and test the rollback path before launch.
8. Move CV bytes to private object storage with short-lived signed URLs, malware scan state, lifecycle retention, and deletion/backup-expiry controls. Database backup alone does not back up CV bytes.
9. Run load/concurrency tests, restore drills, and a security review against the target provider before production approval.

Open decision: select a PostgreSQL provider only after checking free-tier terms, commercial use, sleeping/compute limits, backups, egress, region, data residency, and expected load. Do not assume a free tier is permanent or production-suitable.

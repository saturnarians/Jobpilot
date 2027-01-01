# ADR-0005: PostgreSQL with pgvector as the primary database

**Status:** Accepted. Supersedes ADR-0002.
**Date:** 2027-01-01

## Context

ADR-0002 chose one SQLite file to keep cost and moving parts low. The measured target is now 2,000 to 5,000 users
signing in and running the pipeline at once (docs/operations/load-testing.md). The work since then split the app into
an API, AI workers and browser workers (docs/operations/worker-roles.md) and added fair, claim-based queues
(docs/operations/orchestration.md). SQLite allows one writer at a time, and all processes must share one disk on one
host. Meaning search also needs real vector indexes, and SQLite has none built in.

## Decision

- PostgreSQL 18 is the production database, on the official `pgvector/pgvector` image, with the `vector` and
  `pg_trgm` extensions created by the schema.
- The full schema (SQLite migrations 1–49) is ported as `packages/persistence/postgres/001_schema.sql`. Every later
  migration is written for both databases, and a parity test keeps them the same.
- The app keeps one `DatabasePort`. `openDatabase()` picks PostgreSQL when `DATABASE_URL` is set, and production
  refuses to start without it.
- SQLite stays for development and tests (no setup). All tests that start the API also run on PostgreSQL in CI.
- Existing installs move once with `pnpm db:copy-to-postgres`, which checks every row count.

## Consequences

### Benefits
- Many writers at once: workers on PostgreSQL don't wait behind one write lock, and `FOR UPDATE SKIP LOCKED` works
  for real.
- Workers can run on other hosts. The database is reached over the network, not a shared file.
- Vector search uses an HNSW index, and keyword search uses trigram indexes.
- Standard tools: `pg_dump`, managed hosting (Neon, Supabase, RDS) when wanted, and point-in-time recovery later.

### Costs and trade-offs
- One more service to run. It takes about 1.5 GB of RAM in the production compose file.
- Each query goes over a socket instead of a function call. Simple reads are slower, but concurrent writes scale.
- Two migration files per schema change. The parity test catches a missed one.
- CV files are still on local disk. Running the API on more than one host needs shared object storage first.

## Revisit

- Consider a managed PostgreSQL when backups, upgrades or failover take too much time.
- Add PgBouncer if the total connections come near `max_connections`.
- Move CV files to object storage before running a second API host.

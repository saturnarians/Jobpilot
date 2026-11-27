# Deferred database scale-out evaluation

**Status:** Deferred by accepted [ADR-0002](../adr/0002-single-instance-sqlite.md).

JobPilot will use a single API instance and SQLite as its primary database during the initial product stage. PostgreSQL is not a current production prerequisite, and the local Docker Compose stack does not start PostgreSQL.

This document is retained as a future engineering reference only. Do not spend current delivery effort completing a PostgreSQL cutover unless the revisit triggers in ADR-0002 are met and the decision is reviewed.

## Current operating model
- One API instance owns the SQLite database file.
- The database resides on durable private persistent block storage.
- WAL mode, bounded busy timeout, short write transactions and tested backups are required.
- The SQLite database must not be shared across API replicas or placed on a network filesystem.
- Tenant isolation, constraints, idempotency, transactions and recovery remain mandatory.
- CV bytes remain private file storage and must be backed up consistently with database metadata.

## Future evaluation checklist
1. Record SQLite bottlenecks with production-like metrics: busy/lock rate, write latency, queue lag, CPU, memory and storage.
2. Review PostgreSQL provider cost, region, backups, connection limits, commercial terms, data residency and operational burden.
3. Verify every application service uses the persistence port; remove remaining direct synchronous SQLite access from API handlers.
4. Define forward-only PostgreSQL migrations and a repeatable SQLite export/import process.
5. Validate row counts, foreign keys, tenant ownership, unique constraints and critical data hashes after import.
6. Test concurrency, idempotency, transaction isolation, rate limits and tenant isolation against PostgreSQL.
7. Plan private object storage and durable independent workers before introducing multiple API instances.
8. Define a write freeze or reviewed reconciliation/cutover strategy, rollback window, RPO and RTO.
9. Run load, soak, failure and restore drills before switching production traffic.

## Existing experimental implementation

The repository may retain a PostgreSQL adapter, baseline schema, migration runner and integration tests as dormant engineering artifacts. Their presence does not mean PostgreSQL is the active runtime database or a production gate. Keep them out of the default local Compose stack and do not claim the application is PostgreSQL-ready until the full service/API path and cutover are verified.

## Explicit non-goal

Do not run multiple API instances against a shared SQLite database file, including over NFS or another network filesystem. When horizontal API scaling is needed, migrate to a database designed for that deployment model.
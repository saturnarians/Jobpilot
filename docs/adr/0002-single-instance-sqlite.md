# ADR-0002: Single-instance SQLite deployment

**Status:** Superseded by ADR-0005 (PostgreSQL with pgvector) on 2027-01-01
**Date:** 2026-11-27

## Context

JobPilot is prioritizing completion of its engineering foundation while keeping infrastructure and operating costs low. SQLite already serves as the primary API database. Operating PostgreSQL before workload or operational requirements justify it adds deployment and maintenance cost without immediate product benefit.

## Decision

- Use SQLite as the primary database for the initial deployment.
- Run exactly one JobPilot API instance against one database file on durable, private persistent block storage.
- Use the supported native SQLite driver in production. The built-in SQLite fallback remains limited to local tests/development.
- Configure and verify WAL mode and a bounded busy timeout; keep write transactions short and never hold a database transaction open during external network calls.
- Keep the database file off network filesystems and do not mount the same SQLite file into multiple API instances.
- Keep tenant scoping, constraints, indexes, idempotency and transaction safety mandatory.
- Keep persistence behind the database port where practical, but do not operate PostgreSQL infrastructure until a measured scaling or availability need exists.
- Persist background work in the SQLite outbox and run a separate worker process on the same host and database file. This is process isolation, not horizontal scale-out.
- Do not run the worker on another host, mount SQLite over a network filesystem, or introduce Redis/Kafka as part of the initial deployment.
- Back up and restore the SQLite database and associated private files using a coordinated procedure.

## Consequences

### Benefits
- Lower infrastructure and operating cost during early product validation.
- Fewer moving parts to deploy, monitor, secure and recover.

### Trade-offs and constraints
- The API and worker are separate operating-system processes but share one SQLite file on the same host; SQLite still has one writer at a time and worker concurrency must remain bounded.
- A worker process improves API/worker lifecycle and resource isolation, but does not provide host-level high availability or multi-host scaling.
- SQLite write concurrency and single-writer behavior limit concurrent write throughput.
- The API is not horizontally scalable in this deployment model.
- A host or volume failure can affect the application unless backups and recovery are proven.
- Local CV/file storage is also single-instance unless replaced with shared object storage.
- The 10,000 requests/minute objective is not assumed achievable; it requires representative load, concurrency, soak and failure testing.

## Revisit triggers

Re-evaluate this decision when measured evidence shows sustained SQLite busy/lock contention, unacceptable write latency, storage/backup limitations, availability requirements that require multiple API instances, or background workload that cannot be safely served by the single process. At that point, assess PostgreSQL, private object storage and multi-host worker scheduling together. Do not use a shared network-mounted SQLite file as an intermediate scale-out strategy.

## Verification required before public production

- Confirm production uses the native SQLite driver and a durable persistent volume.
- Verify WAL and busy-timeout configuration at runtime.
- Verify only one API instance is scheduled and deployment configuration prevents accidental replicas.
- Exercise concurrent read/write workloads and record p50/p95/p99 latency, busy errors, error rate and resource usage.
- Complete backup and restore drills covering the database and private CV files.
- Verify tenant isolation, idempotency, transaction rollback and process-restart recovery.

## References
- `docs/architecture/system-architecture.md`
- `docs/operations/production-runbook.md`
- `docs/operations/postgres.md`
- `PHASES.md`

## 2026-11-27 amendment — same-host worker process

The initial single-process worker deferral is superseded for Instant Apply M4.3 by the explicit engineering decision to run the worker as a separate process while retaining SQLite. The API and worker must use the exact same JOBPILOT_DB_PATH on the same host and local persistent filesystem. The API remains a single instance. The worker is not a second API replica and must not be scheduled on another host. SQLite WAL and busy timeout remain enabled; transactions stay short. The durable outbox, lease fencing, retry budget and idempotent handlers provide recovery semantics. Redis, Kafka, shared/network-mounted SQLite and multi-host execution remain out of scope.

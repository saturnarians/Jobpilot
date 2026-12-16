# JobPilot Platform Architecture

**Status:** Architecture direction; verify implementation before treating any component as shipped.
**Architecture style:** Modular monolith, feature-based modules, DDD boundaries and Hexagonal Architecture (Ports and Adapters).

## Product scope

JobPilot supports job discovery, matching, candidate profile evidence, application-material preparation, user-guided application assistance and application tracking for Nigeria and global remote opportunities. Hybrid execution is governed by [ADR-0001](../adr/0001-hybrid-human-supervised-execution.md).

## Logical boundaries

- **Identity and tenancy:** authenticated users, tenant membership, sessions, extension handoff credentials and scoped authorization.
- **Candidate profile:** profile facts, verification/provenance and CV metadata/private file access.
- **Job discovery:** source registry, authorized collectors, normalization, deduplication, freshness and attribution.
- **Matching:** explainable scoring against explicit candidate facts and preferences.
- **Application materials:** grounded drafts, claim provenance and candidate review.
- **Application lifecycle:** saved jobs, applications, status transitions and idempotency.
- **Execution:** consent, execution preferences, policy evaluation, orchestrator, adapter registry, budgets, events and outcome reconciliation. The hybrid execution domain is proposed until implemented.
- **Operations:** source health, audit, telemetry, readiness and release controls.

## Dependency direction

Web UI, CLI and the Chrome extension call authenticated transport adapters. The extension owns only browser capture/confirmation and calls the same Instant Apply application service as the web launcher. Application use cases depend on domain contracts and ports. Domain logic must not import HTTP framework, UI, database driver or provider SDK details. Infrastructure adapters implement ports and are composed at the application boundary.

```mermaid
flowchart TD
  UI[Web UI / CLI / Chrome extension] --> API[HTTP and command adapters]
  API --> APP[Application use cases]
  APP --> DOMAIN[Feature domain modules]
  DOMAIN --> PORTS[Repository, queue, clock, policy and provider ports]
  PORTS --> INFRA[SQLite adapter / private file storage / provider adapters]
  APP --> AUDIT[Audit and telemetry ports]
```

Diagrams of what is built today: [architecture](../diagrams/architecture.mmd) (layers and boundaries), [system design](../diagrams/system-design.mmd) (main flows on one server) and [stack alignment](../diagrams/stack-alignment.mmd) (each tool and its job).

## Deployment decision — initial release

**Accepted: single API instance with SQLite as the primary database.** Run one JobPilot API process against one durable local SQLite database file on persistent block storage. Keep the database and CV files on private persistent volumes; do not place SQLite on a network filesystem or share its database file between API instances. Use WAL mode, a bounded busy timeout, short write transactions, and tested backup/restore procedures.

The API remains a modular monolith. Background work may execute within the same deployment initially, but jobs must be persisted and recover safely after process restart. Keep worker and storage boundaries behind ports so they can evolve without prematurely deploying separate services.

**Scaling path:** when measured write contention, availability requirements, storage needs, or operational limits justify it, evaluate PostgreSQL and independent workers before adding multiple API instances. Multi-instance operation is explicitly out of scope for the initial SQLite deployment. Do not use a shared network-mounted SQLite file as a substitute.

## Multi-tenancy and capacity

All user-owned records and side effects are scoped to tenant and user on the server. Use tenant-aware unique constraints, indexes, bounded pagination, request budgets, queue backpressure and per-tenant quotas. The target of 10,000 requests/minute is a future capacity objective, not a current benchmark or guarantee. Validate the single-instance deployment with representative read/write load, concurrency, soak and failure tests; report p50/p95/p99 latency, error rates, lock/busy rates and resource saturation. Do not promise the target until measured.

## Architecture rules

- Keep features modular and domain ownership explicit.
- Prefer existing packages and ports before introducing new abstractions.
- Use runtime validation at trust boundaries and persistence constraints for integrity.
- Keep provider-specific behavior in replaceable adapters.
- Make side effects idempotent where possible and reconcile uncertain external outcomes.
- Fail closed on unknown authorization, consent, adapter capability or policy state.
- Update API, schema, DB and tests together when behavior or persistence changes.

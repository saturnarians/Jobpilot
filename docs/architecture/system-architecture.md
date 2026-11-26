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
  PORTS --> INFRA[SQLite today / PostgreSQL target / storage / queue / ATS adapters]
  APP --> AUDIT[Audit and telemetry ports]
```

## Deployment evolution

Start with a modular monolith and a single deployable API. Keep long-running collection and execution work behind worker interfaces; introduce durable queues and independent workers when required by workload and reliability. Do not split services without measured scaling, isolation or deployment reasons.

Production multi-instance operation requires PostgreSQL, private shared object storage, durable queues, distributed rate limits, backup/restore, observability and tested deployment procedures. Existing SQLite/local-file behavior is not proof of multi-instance readiness.

## Multi-tenancy and capacity

All user-owned records and side effects are scoped to tenant and user on the server. Use tenant-aware unique constraints, indexes, bounded pagination, request budgets, queue backpressure and per-tenant quotas. The target of 10,000 requests/minute is a capacity objective, not a current benchmark or guarantee. Validate it with representative load, soak and failure tests, reporting p50/p95/p99 latency, error rates, queue lag and resource saturation.

## Architecture rules

- Keep features modular and domain ownership explicit.
- Prefer existing packages and ports before introducing new abstractions.
- Use runtime validation at trust boundaries and persistence constraints for integrity.
- Keep provider-specific behavior in replaceable adapters.
- Make side effects idempotent where possible and reconcile uncertain external outcomes.
- Fail closed on unknown authorization, consent, adapter capability or policy state.
- Update API, schema, DB and tests together when behavior or persistence changes.

# ADR-0001: Hybrid, human-supervised application execution

- **Status:** Accepted
- **Date:** 2026-11-20
- **Decision owners:** JobPilot product and engineering
- **Scope:** Candidate-authorized job application preparation, form assistance, and submission

## Context

JobPilot must reduce repetitive application work without treating a user's broad preference as unlimited authority to act on external platforms. Existing Phase 4 behavior is intentionally user-guided: the `manual-web` adapter returns an employer application URL, does not fill or submit forms, and has `supportsSubmit: false`. The current safety policy already requires explicit consent, factual profile grounding, challenge handoff, trusted submission confirmation, and no blind retries.

We need a product model that can grow toward agentic execution while retaining clear candidate control, platform authorization, tenant isolation, and auditable outcomes.

## Decision

Adopt **Model C: Hybrid, human-supervised autonomy**.

JobPilot exposes three user-selectable execution modes:

1. **Manual** — prepare materials and guide the candidate; the candidate performs form entry and submission.
2. **Approval-required** — prepare and, where a verified adapter permits it, populate supported form fields; the candidate reviews and approves before submission.
3. **Autonomous** — perform only explicitly authorized, bounded workflows using a currently verified adapter whose authorization and capabilities permit the requested action.

The default is **Approval-required** as the intended product default. Until per-user preference persistence and UI are implemented, existing runtime behavior remains unchanged and user-guided. This ADR does not enable automatic submission or change the current `manual-web` adapter.

## Hard authorization gates

An execution request is allowed only when all applicable gates pass:

- Authenticated actor and tenant ownership are verified server-side.
- The candidate has granted explicit, scoped, unexpired, revocable consent for the requested action.
- The selected execution mode permits the action.
- The adapter is currently `SUPPORTED`, explicitly advertises the requested capability, and has a documented authorization basis and verification evidence.
- Required candidate facts are approved and sufficiently verified; unknown or sensitive declarations require human review.
- The platform does not require a human confirmation that has not been provided.
- No CAPTCHA, MFA, login challenge, access restriction, rate limit, or unsupported step is being bypassed.
- Per-user, per-tenant, per-adapter and per-run limits permit the action.
- The request is idempotently recorded before external side effects.

A user preference is necessary but never sufficient authorization. Adapter/source policy and platform-specific requirements take precedence.

## Required execution states and outcomes

Reuse existing lifecycle contracts where they fit. The execution workflow must represent at least:

`READY`, `QUEUED`, `RUNNING`, `NEEDS_REVIEW`, `BLOCKED`, `SUBMITTED`, `FAILED`, `CANCELLED`, and `SUBMISSION_UNKNOWN`.

A form-fill event is not a submission. A submit-button click is not proof of submission. `SUBMITTED` requires a documented trusted confirmation signal. An ambiguous outcome after a submit attempt becomes `SUBMISSION_UNKNOWN` and must not be blindly retried.

## Safety and operational requirements

- Sensitive legal, eligibility, demographic, salary, clearance, or similarly consequential declarations require candidate review.
- CAPTCHA/MFA/access challenges pause execution and hand control to the candidate; no bypass or solver is permitted.
- Candidate cancellation and authorization revocation stop new work and cancel queued work where possible.
- Every state transition, policy decision, consent reference, adapter version, attempt, and outcome is auditable without storing raw CVs, passwords, cookies, tokens, or full form contents.
- Budgets and rate limits are enforced server-side. Autonomous mode is bounded, not unlimited.
- Unknown policy state, unavailable authorization evidence, adapter degradation, or uncertain external outcome fails closed.

## Architecture

Implement as a modular domain capability inside the existing application first:

- **Domain:** execution policy, consent, lifecycle, budgets, idempotency and outcome reconciliation.
- **Application:** orchestrator/use cases coordinating policy, adapter and repositories.
- **Ports:** execution repository, consent repository, adapter registry, queue, clock, audit writer and policy evaluator.
- **Adapters:** provider-specific ATS/browser/API integrations with explicit capability declarations.
- **Transport:** authenticated API endpoints; UI settings are not trusted enforcement points.
- **Workers:** durable asynchronous execution may be introduced when implementation and measured workload justify it.

Do not create microservices solely for this decision. Preserve feature-based modules, DDD boundaries and Hexagonal Architecture.

## Data and tenancy

Execution preferences, consent, budgets, runs, attempts and events must be scoped to the authenticated user and tenant. Database constraints and repository queries must enforce isolation; client-supplied tenant IDs are never authority. Audit events are append-only through normal application workflows. Consent records include scope, grantor, grant time, expiry and revocation time.

## Consequences

### Positive
- Clear progression from user-guided assistance to bounded agentic execution.
- Candidate agency and platform rules remain enforceable.
- Adapter capabilities can be introduced incrementally and independently.
- Failures and uncertain submissions are observable and recoverable without duplicate applications.

### Trade-offs
- More domain states, audit records and policy checks than a simple auto-apply toggle.
- Human review adds friction and may reduce raw application throughput.
- Each ATS adapter requires authorization review, maintenance, fixtures and end-to-end verification.
- Durable queues, PostgreSQL and distributed limits become prerequisites for reliable multi-instance autonomous execution.

## Rollout and acceptance criteria

1. Document execution modes and this decision.
2. Define proposed domain/API contracts without presenting them as implemented.
3. Persist user preferences and consent through authenticated, tenant-scoped storage.
4. Implement policy evaluation and state transitions with unit and integration tests.
5. Keep current `manual-web` behavior unchanged.
6. Add one ATS adapter only after permission, stable supported interface, success confirmation and safety tests are verified.
7. Enable autonomous execution only behind per-adapter and per-user gates, budgets, audit, pause and revocation.

Acceptance requires negative tests for missing/expired/revoked consent, unsupported adapter capabilities, cross-tenant access, unverified facts, sensitive fields, challenge boundaries, duplicate requests, cancellation, rate limits, and timeout-after-submit.

## References

- `docs/automation-safety.md`
- `docs/product/execution-modes.md`
- `docs/product/execution-schema.md`
- `docs/api_contract.md`
- `PHASES.md`

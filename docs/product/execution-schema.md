# JobPilot Execution Domain Schema

**Status:** Partially implemented contract. Preference and consent persistence are implemented in the current branch; execution runs, events and budgets remain proposed.
**Decision:** [ADR-0001](../adr/0001-hybrid-human-supervised-execution.md).

This schema describes the minimum conceptual model for hybrid execution. Before implementation, inspect existing application, consent, event and idempotency tables; extend them where appropriate rather than creating duplicate sources of truth.

## Enums

```ts
export const executionModes = [
  "MANUAL",
  "APPROVAL_REQUIRED",
  "AUTONOMOUS",
] as const;

export type ExecutionMode = (typeof executionModes)[number];

export const executionStates = [
  "READY",
  "QUEUED",
  "RUNNING",
  "NEEDS_REVIEW",
  "BLOCKED",
  "SUBMITTED",
  "FAILED",
  "CANCELLED",
  "SUBMISSION_UNKNOWN",
] as const;

export type ExecutionState = (typeof executionStates)[number];

export const adapterSupportStates = [
  "SUPPORTED",
  "DEGRADED",
  "USER_GUIDED_ONLY",
  "DISABLED",
] as const;
```

## Core records

Implementation mapping:
- `ExecutionPreference` and `ExecutionConsent` are persisted by migration `004_execution_preferences_and_consents.sql` and `packages/execution/src/execution-settings.ts`.
- ExecutionRun, ExecutionEvent and ExecutionBudget are still proposed and have no runtime persistence yet.

### ExecutionPreference

- `id`: opaque identifier
- `tenantId`, `userId`: authenticated ownership scope
- `mode`: `ExecutionMode`
- `updatedAt`: UTC timestamp
- Unique constraint: one active preference per tenant/user.

Default mode is `APPROVAL_REQUIRED` at the product layer. Existing runtime behavior remains user-guided until preference persistence and enforcement are implemented.

### ExecutionConsent

- `id`, `tenantId`, `userId`
- `scope`: explicit action scopes such as `DRAFT`, `AUTOFILL`, `SUBMIT`
- `target`: optional adapter/platform/application scope
- `grantedAt`, `expiresAt`, `revokedAt`
- `policyVersion`, `consentTextVersion`
- Consent is immutable in grant scope; revocation is recorded, not erased.
- A mode preference is not consent. Submission consent is distinct from drafting/autofill consent.

### ExecutionRun

- `id`, `tenantId`, `userId`, `applicationId`
- `adapterId`, `adapterVersion`, `mode`
- `state`: `ExecutionState`
- `idempotencyKey`, `requestHash`
- `startedAt`, `finishedAt`, `createdAt`, `updatedAt`
- `blockedReason`: sanitized stable reason code, nullable
- Unique idempotency scope must prevent duplicate internal runs for the same user/application/action.

### ExecutionEvent

- `id`, `tenantId`, `runId`
- `eventType`, `fromState`, `toState`
- `actorType`, `actorId` (nullable for system)
- `correlationId`, `occurredAt`
- `metadata`: allowlisted non-sensitive metadata only
- Append-only in normal application workflows.

### ExecutionBudget

- `id`, `tenantId`, `userId`, optional `adapterId`
- `period`, `maxRuns`, `maxConcurrentRuns`
- `usedRuns`, `resetAt`, `updatedAt`
- Enforced atomically by the persistence/policy layer; numeric defaults require product and operational review.

## Invariants

1. Every record is tenant- and user-scoped; repositories derive scope from authenticated context.
2. Missing, expired or revoked consent denies the corresponding action.
3. The requested action must be supported by a currently verified adapter.
4. A preference never overrides platform confirmation or adapter restrictions.
5. Unknown required facts or sensitive fields require review.
6. `SUBMITTED` requires trusted confirmation; unknown outcome maps to `SUBMISSION_UNKNOWN`.
7. `SUBMISSION_UNKNOWN` cannot transition directly to a new submission attempt without reconciliation.
8. Duplicate idempotency keys with different request hashes conflict.
9. Cancellation/revocation prevents new work and cancels queued work where possible.
10. Event and audit payloads must not include secrets, cookies, raw CVs or full application answers.

## Persistence guidance

Use the existing database abstraction and migration conventions. PostgreSQL is the intended production database per the project migration plan, but this proposal does not claim that the PostgreSQL adapter exists. Add foreign keys, tenant-aware uniqueness, indexes for owner/state/created time, append-only event handling, and transaction boundaries for run creation plus event/audit writes. Test concurrent idempotency and budget enforcement.

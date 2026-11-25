# JobPilot Launch Readiness Registry — Database Design

> **Scope warning:** This file defines database design for the internal Launch Readiness Registry only. It is not the platform-wide JobPilot database design. Hybrid execution persistence is proposed in `docs/product/execution-schema.md`; inspect existing tables and migration conventions before implementation.

**Status:** Proposed\
**Database:** PostgreSQL\
**Migration style:** Versioned SQL migrations, reviewed and tested
before deployment

## 1. Design principles

1.  Preserve verification history; do not overwrite the latest result in
    place.
2.  Keep the requirement catalog aligned with version-controlled
    definitions.
3.  Scope every verification to an explicit environment.
4.  Store evidence references, not raw evidence files or secrets.
5.  Make readiness calculations deterministic and fail closed.
6.  Record administrative mutations in an audit trail.
7.  Enforce data integrity with database constraints as well as
    application validation.
8.  Use least-privilege access and explicit server-side authorization.

This design describes the readiness registry only. It does not replace
JobPilot's user, tenant, job, application, document, or automation
tables.

## 2. Entity relationship diagram

``` mermaid
erDiagram
    READINESS_REQUIREMENTS ||--o{ READINESS_VERIFICATIONS : has
    READINESS_VERIFICATIONS ||--o{ READINESS_AUDIT_EVENTS : referenced_by

    READINESS_REQUIREMENTS {
        text id PK
        text category
        text title
        boolean critical
        boolean active
        text source_path
        text policy_version
        integer max_age_hours
        timestamptz created_at
        timestamptz updated_at
    }

    READINESS_VERIFICATIONS {
        uuid id PK
        text requirement_id FK
        text environment
        text status
        text evidence_uri
        text verification_method
        text verified_by
        timestamptz verified_at
        timestamptz expires_at
        text notes
        text request_id
        timestamptz created_at
    }

    READINESS_AUDIT_EVENTS {
        uuid id PK
        text actor_id
        text action
        text target_type
        text target_id
        text environment
        text request_id
        jsonb metadata
        timestamptz occurred_at
    }
```

`verified_by` and `actor_id` are shown as text to avoid assuming a
particular authentication schema. If JobPilot already has a stable
internal user table, use a foreign key to that table after confirming
the correct identity model.

## 3. Tables

### 3.1 `readiness_requirements`

Stores the synchronized requirement catalog.

  -----------------------------------------------------------------------
  Column                  Type                    Rules
  ----------------------- ----------------------- -----------------------
  `id`                    `text`                  Primary key; stable ID
                                                  such as `DB-001`

  `category`              `text`                  Required, non-empty

  `title`                 `text`                  Required, non-empty

  `description`           `text`                  Required

  `verification_method`   `text`                  Required, repeatable
                                                  instructions or
                                                  reference

  `critical`              `boolean`               Required, default false

  `active`                `boolean`               Required, default true

  `source_path`           `text`                  Repository-relative
                                                  path

  `policy_version`        `text`                  Required

  `max_age_hours`         `integer`               Nullable only where
                                                  policy explicitly
                                                  allows no expiry;
                                                  positive when set

  `created_at`            `timestamptz`           Required

  `updated_at`            `timestamptz`           Required
  -----------------------------------------------------------------------

Do not hard-delete requirements with history. Set `active = false` and
keep the record.

### 3.2 `readiness_verifications`

Append-only verification events.

  -----------------------------------------------------------------------
  Column                  Type                    Rules
  ----------------------- ----------------------- -----------------------
  `id`                    `uuid`                  Primary key

  `requirement_id`        `text`                  FK to requirement

  `environment`           `text`                  Required; validate
                                                  against configured
                                                  allowlist

  `status`                `text`                  One of `NOT_STARTED`,
                                                  `IN_PROGRESS`, `PASS`,
                                                  `FAIL`, `BLOCKED`

  `evidence_uri`          `text`                  Nullable reference;
                                                  validate scheme and
                                                  host in application

  `verification_method`   `text`                  Required

  `verified_by`           `text`                  Nullable for non-pass
                                                  states if policy allows

  `verified_at`           `timestamptz`           Nullable for non-pass
                                                  states if policy allows

  `expires_at`            `timestamptz`           Optional; later than
                                                  `verified_at`

  `notes`                 `text`                  Optional; no secrets or
                                                  unnecessary personal
                                                  data

  `request_id`            `text`                  Optional correlation ID

  `created_at`            `timestamptz`           Required
  -----------------------------------------------------------------------

Every verification is retained. The "current status" is derived from
history according to the defined selection and expiry policy.

### 3.3 `readiness_audit_events`

Append-only audit trail for requirement and verification actions.

  -----------------------------------------------------------------------
  Column                  Type                    Rules
  ----------------------- ----------------------- -----------------------
  `id`                    `uuid`                  Primary key

  `actor_id`              `text`                  Trusted identity
                                                  identifier

  `action`                `text`                  Required, allowlisted
                                                  action name

  `target_type`           `text`                  Required

  `target_id`             `text`                  Required

  `environment`           `text`                  Nullable

  `request_id`            `text`                  Nullable correlation ID

  `metadata`              `jsonb`                 Required, allowlisted
                                                  non-sensitive fields
                                                  only

  `occurred_at`           `timestamptz`           Required
  -----------------------------------------------------------------------

Normal application roles should not be able to delete audit events.
Consider a dedicated database role for inserts and restricted read
access.

## 4. Example migration

This is a starting migration, not a substitute for adapting identity
references, naming, extensions, and migration conventions to the
existing repository.

``` sql
BEGIN;

CREATE TABLE IF NOT EXISTS readiness_requirements (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (length(trim(category)) > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  description TEXT NOT NULL DEFAULT '',
  verification_method TEXT NOT NULL CHECK (length(trim(verification_method)) > 0),
  critical BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  source_path TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  max_age_hours INTEGER NULL CHECK (max_age_hours IS NULL OR max_age_hours > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS readiness_verifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  requirement_id TEXT NOT NULL REFERENCES readiness_requirements(id) ON DELETE RESTRICT,
  environment TEXT NOT NULL CHECK (length(trim(environment)) > 0),
  status TEXT NOT NULL CHECK (
    status IN ('NOT_STARTED', 'IN_PROGRESS', 'PASS', 'FAIL', 'BLOCKED')
  ),
  evidence_uri TEXT NULL,
  verification_method TEXT NOT NULL CHECK (length(trim(verification_method)) > 0),
  verified_by TEXT NULL,
  verified_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NULL,
  notes TEXT NULL,
  request_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    status <> 'PASS'
    OR (verified_by IS NOT NULL AND verified_at IS NOT NULL)
  ),
  CHECK (
    expires_at IS NULL
    OR verified_at IS NULL
    OR expires_at > verified_at
  )
);

CREATE TABLE IF NOT EXISTS readiness_audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id TEXT NULL,
  action TEXT NOT NULL CHECK (length(trim(action)) > 0),
  target_type TEXT NOT NULL CHECK (length(trim(target_type)) > 0),
  target_id TEXT NOT NULL CHECK (length(trim(target_id)) > 0),
  environment TEXT NULL,
  request_id TEXT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_readiness_verifications_requirement_env_created
  ON readiness_verifications (requirement_id, environment, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_readiness_verifications_env_created
  ON readiness_verifications (environment, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_readiness_requirements_active_category
  ON readiness_requirements (active, category);

CREATE INDEX IF NOT EXISTS idx_readiness_audit_target_time
  ON readiness_audit_events (target_type, target_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_readiness_audit_actor_time
  ON readiness_audit_events (actor_id, occurred_at DESC);

COMMIT;
```

Notes: - `gen_random_uuid()` availability depends on the PostgreSQL
version and enabled extensions; verify in the target environment. - The
database `CHECK` above enforces required verifier metadata for a pass,
but the stricter "critical pass requires evidence" rule depends on
requirement criticality and is best enforced in the domain service or
with a carefully designed trigger. - A `CHECK` constraint cannot
validate an evidence host against a runtime allowlist. Enforce that in
application code. - If the repository uses Supabase, integrate with its
existing migration and role conventions rather than creating a parallel
migration mechanism.

## 5. Selecting the latest verification

Define the selection rule explicitly. A common starting point is the
latest record by `created_at` for each requirement and environment, with
a stable tie-breaker on `id`.

Example query:

``` sql
SELECT DISTINCT ON (v.requirement_id)
  v.*
FROM readiness_verifications AS v
WHERE v.environment = $1
  AND v.requirement_id = ANY($2::text[])
ORDER BY v.requirement_id, v.created_at DESC, v.id DESC;
```

Use parameterized queries. Do not interpolate the environment or
requirement IDs into SQL strings.

Important policy decision: a later `IN_PROGRESS` record should generally
supersede an older `PASS`; otherwise a check could appear green while a
new verification is underway. A correction should be a new record with
an explicit reason. If the project needs to distinguish "verification
attempt" from "reviewed result," model those concepts explicitly rather
than relying on ad hoc ordering.

## 6. Readiness query strategy

For the MVP: 1. Fetch all active requirements for the current policy
version. 2. Fetch the latest verification per requirement for the
requested environment. 3. Apply freshness rules using the domain service
and an injected clock. 4. Return a summary and blocker list.

For a larger catalog, use `DISTINCT ON`, a lateral join, or a tested
window-function query to select the latest verification efficiently.
Measure before introducing a materialized view or cache.

Never return `READY` merely because the verification query returned zero
rows. Missing rows mean missing verification.

## 7. Transactions and consistency

When recording a verification: 1. Validate the actor and payload. 2.
Begin a transaction. 3. Insert the verification record. 4. Insert its
audit event. 5. Commit both records together.

If the audit insert fails, roll back the verification insert. This
ensures the application does not create unaudited changes.

Requirement catalog synchronization should use an explicit transaction
and should not delete historical requirements. Catalog updates must
preserve IDs and should surface changes that materially affect
verification meaning.

## 8. Access control

-   Only authorized internal admins can read and write the registry in
    MVP.
-   Tenant membership does not imply internal-admin privileges.
-   Enforce authorization in the application server on every request.
-   Use database grants to restrict direct access.
-   If Supabase client access is enabled for these tables, add and test
    restrictive Row Level Security policies; do not rely on the
    application UI alone.
-   Keep privileged service credentials server-side and avoid exposing
    them to client bundles.
-   A CI gate should use a separate least-privilege identity and should
    be allowed only to read the required summary.

## 9. Retention and privacy

-   Keep verification and audit history for a documented retention
    period appropriate to launch governance.
-   Avoid storing raw logs, screenshots, job applications, CVs,
    credentials, cookies, or tokens in notes or metadata.
-   Store evidence artifacts in a controlled external system and
    reference them with access-controlled URIs.
-   Define how long audit data is retained and who can view it.
-   If the platform has regulatory or contractual retention
    requirements, align the policy before deployment.

## 10. Migration and rollout plan

1.  Confirm PostgreSQL version, migration tool, auth identity type, and
    existing naming conventions.
2.  Add the schema in a new migration; do not edit an already-applied
    migration.
3.  Run migrations against an empty database and a representative
    staging copy.
4.  Add catalog seed/synchronization with duplicate-ID and drift checks.
5.  Add domain and repository tests.
6.  Add authorization and audit integration tests.
7.  Seed the initial requirement set with `NOT_STARTED` as the effective
    state until evidence is recorded.
8.  Deploy to staging, record verification results, and validate the
    gate.
9.  Enable the production release gate only after failure-mode tests
    pass.

## 11. Required database tests

-   Duplicate requirement ID is rejected.
-   Unknown requirement foreign key is rejected.
-   Invalid status is rejected.
-   `PASS` without verifier or verification time is rejected.
-   Expiry earlier than verification time is rejected.
-   A later non-passing record supersedes an older pass.
-   Verification records remain after a requirement is retired.
-   Verification insert and audit insert are atomic.
-   Environment filters never leak results across environments.
-   Missing verification yields a blocker, never a pass.
-   Ordinary application credentials cannot delete audit events.

## 12. Runtime execution tables (proposed extension)

The readiness registry tables do not replace JobPilot's application and execution records. Add the following tables only after aligning them with existing `applications`, `users`, and tenancy conventions.

### 12.1 `execution_attempts`

Purpose: represent one concrete attempt to perform an authorized application workflow.

Suggested columns:
- `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- `application_id UUID NOT NULL` referencing the existing application table
- `adapter_id TEXT NOT NULL`
- `adapter_version TEXT NOT NULL`
- `environment TEXT NOT NULL`
- `state TEXT NOT NULL` constrained to the execution state enum
- `idempotency_key TEXT NOT NULL`
- `attempt_number INTEGER NOT NULL CHECK (attempt_number > 0)`
- `failure_class TEXT NULL` constrained to `RETRYABLE`, `NON_RETRYABLE`, `OUTCOME_UNKNOWN`
- `error_code TEXT NULL`
- `confirmation_type TEXT NULL`
- `confirmation_reference TEXT NULL`
- `started_at TIMESTAMPTZ NULL`
- `completed_at TIMESTAMPTZ NULL`
- `request_id TEXT NULL`
- `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`

Constraints and indexes:
- Unique idempotency key in the correct scope, such as `(application_id, idempotency_key)`.
- Index `(application_id, created_at DESC)`.
- Index `(state, created_at)` for queue recovery and operational inspection.
- If a worker lease is needed, model it explicitly with `lease_owner`, `lease_expires_at`, and atomic claim semantics rather than relying on a process-local lock.
- Add foreign keys using the actual existing ID types; do not assume application IDs are UUIDs without checking the current schema.

### 12.2 `execution_events`

Purpose: append-only history of state transitions and meaningful execution events.

Suggested columns:
- `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- `execution_attempt_id UUID NOT NULL REFERENCES execution_attempts(id) ON DELETE RESTRICT`
- `event_type TEXT NOT NULL`
- `from_state TEXT NULL`
- `to_state TEXT NULL`
- `metadata JSONB NOT NULL DEFAULT '{}'::jsonb`
- `request_id TEXT NULL`
- `occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()`

Index `(execution_attempt_id, occurred_at, id)`. Metadata must be allowlisted and must not contain raw forms, CV content, passwords, cookies, or access tokens.

### 12.3 `adapter_health_snapshots` (optional)

Purpose: store periodically computed adapter health summaries, not every raw telemetry event.

Suggested columns:
- `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`
- `adapter_id TEXT NOT NULL`
- `adapter_version TEXT NOT NULL`
- `window_start TIMESTAMPTZ NOT NULL`
- `window_end TIMESTAMPTZ NOT NULL`
- `attempt_count INTEGER NOT NULL CHECK (attempt_count >= 0)`
- `confirmed_count INTEGER NOT NULL CHECK (confirmed_count >= 0)`
- `partial_fill_count INTEGER NOT NULL CHECK (partial_fill_count >= 0)`
- `blocked_count INTEGER NOT NULL CHECK (blocked_count >= 0)`
- `unknown_outcome_count INTEGER NOT NULL CHECK (unknown_outcome_count >= 0)`
- `error_count INTEGER NOT NULL CHECK (error_count >= 0)`
- `support_status TEXT NOT NULL`
- `computed_at TIMESTAMPTZ NOT NULL DEFAULT now()`

Check that `window_end > window_start`, and validate that counts are logically consistent. Use a uniqueness constraint such as `(adapter_id, adapter_version, window_start, window_end)` if snapshots are recomputed deterministically.

## 13. Idempotency, state transitions, and transaction rules

- Create the logical execution intent and its idempotency key before enqueueing work.
- Enforce uniqueness in PostgreSQL; application-level “check then insert” alone is race-prone.
- A worker must claim work atomically and use a lease or equivalent recovery mechanism.
- Persist the state transition and corresponding event in one transaction.
- Do not allow direct client updates to `state`, `failure_class`, or confirmation fields.
- `SUBMITTED` requires an adapter-defined confirmation type and a sanitized confirmation reference or equivalent trusted evidence.
- `SUBMISSION_UNKNOWN` blocks automatic requeue until reconciliation or human review.
- Keep raw telemetry short-lived or aggregate it, according to a documented retention policy. Preserve audit and execution events for the period required by product and legal policy.

## 14. Telemetry privacy and access

- Browser extension telemetry is untrusted input. Validate the schema and authenticate the sender when possible.
- Limit request body size and rate; reject arbitrary metadata fields.
- Never store cookies, passwords, authorization headers, raw CVs, full form DOM, or full answers in telemetry.
- Use least-privilege database roles. The extension must not connect directly to PostgreSQL using a privileged key.
- Restrict adapter health summaries to internal admins; users should see only their own execution records.
- If multi-tenancy applies, every user-owned execution query must be tenant-scoped and protected by the existing authorization/RLS model.

## 15. Additional database tests

- Concurrent requests with the same idempotency key create at most one logical attempt.
- Two workers cannot hold a valid lease for the same attempt simultaneously.
- Invalid state transitions are rejected by domain logic and tested.
- A submit timeout produces `SUBMISSION_UNKNOWN` unless confirmation resolves it.
- `SUBMITTED` cannot be recorded without the required confirmation evidence.
- State change and event insert are atomic.
- User A cannot read User B's execution attempts or event history.
- Tenant scope is enforced wherever the existing platform uses tenants.
- Telemetry payloads exceeding the configured limit are rejected.
- Telemetry metadata cannot store prohibited sensitive fields.
- Adapter health calculations retain sample counts and time windows.


## 16. Instant Apply persistence additions (proposed; migration not written)

This section extends the existing application and execution model. It does not authorize creation of duplicate `applications`, `generated_materials`, `application_events`, `execution_attempts` or `execution_events` tables.

### 16.1 Reuse first

Before adding tables, inspect current migrations and repositories for:
- `tenants` and `users`;
- `jobs` and source attribution;
- `applications` and `application_idempotency`;
- `generated_materials` and review state;
- `application_events`;
- proposed/current `execution_attempts` and `execution_events`;
- existing queue/outbox and storage abstractions.

Extend the existing records and lifecycle when they already express the requirement.

### 16.2 Candidate `instant_apply_sessions`

Only add this table if no existing entity can own the preparation workflow. Candidate fields:

- `id`: primary key using the repository's established ID type;
- `tenant_id`, `user_id`: owner scope, with composite integrity constraints where supported;
- `entry_point`: constrained enum/text;
- `original_url`: retained only under an explicit retention policy;
- `canonical_url_hash`: deduplication key, not an authorization token;
- `status`: constrained preparation state;
- `job_snapshot_id`: reference to a snapshot if a separate snapshot entity is justified;
- `application_id`: nullable reference to the existing application;
- `consent_policy_version`, `created_at`, `updated_at`, `expires_at`.

A partial unique index may prevent concurrent active duplicates on `(tenant_id, user_id, canonical_url_hash)`. Define the exact non-terminal state set in the migration and test transitions. Do not include the primary key in the uniqueness key; that would not deduplicate sessions.

### 16.3 Candidate `job_page_snapshots`

Only add a snapshot table if existing `jobs` cannot preserve the source payload needed for application preparation. Candidate fields:

- tenant scope and owner/session reference;
- source URL and hostname;
- normalized job JSON payload;
- content hash;
- extraction method and adapter version;
- extracted timestamp and retention expiry.

Keep snapshots minimal and delete them according to source terms, privacy policy and retention requirements. User-submitted URLs do not grant rights to republish listings.

### 16.4 Existing execution model

The current design already describes `execution_attempts` and `execution_events` in Section 12. Reuse those records for Instant Apply. Do not introduce a parallel `application_executions` table or a second execution state machine.

### 16.5 Transaction and idempotency requirements

- Persist intake and durable queue/outbox intent atomically before acknowledging `202 Accepted`.
- Bind idempotency to tenant, user, operation and canonical payload hash.
- Same key with a different payload is a conflict.
- Claim queue work with atomic leases; expired leases may be recovered without duplicate logical side effects.
- Record state transition and event in one transaction.
- Enforce tenant ownership with composite foreign keys/constraints where compatible with existing IDs and migration style.
- Keep execution event history append-only through normal workflows.
- Test concurrent duplicate intake, worker crash/recovery, lease expiry, invalid transitions, cross-tenant references and deletion/retention.

### 16.6 Migration gate

No production SQL should be generated from this proposal until the active schema, SQLite migration conventions, PostgreSQL migration plan, ID types and production driver are reconciled. SQLite and PostgreSQL behavior must be tested independently.

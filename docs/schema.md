# JobPilot Launch Readiness Registry — Domain and API Schema

> **Scope warning:** This file defines schemas for the internal Launch Readiness Registry only. It is not the platform-wide JobPilot domain schema. Proposed application execution contracts live in `docs/product/execution-schema.md`.

**Status:** Proposed\
**Validation approach:** TypeScript types plus runtime validation (for
example, Zod)

## 1. Naming conventions

-   Requirement IDs are stable uppercase identifiers such as `HOST-001`,
    `DB-001`, `JOB-001`, and `OPS-001`.
-   Environment identifiers are lowercase and drawn from a configured
    allowlist.
-   API version is explicit: `/api/v1/admin/readiness`.
-   Timestamps are stored in UTC and returned as ISO 8601 strings.
-   Unknown fields should be rejected for security-sensitive write
    operations where practical.

## 2. Core enums

``` ts
export const readinessStatuses = [
  "NOT_STARTED",
  "IN_PROGRESS",
  "PASS",
  "FAIL",
  "BLOCKED",
] as const;

export type ReadinessStatus = (typeof readinessStatuses)[number];

export const readinessOutcomes = [
  "READY",
  "NOT_READY",
  "REVIEW_REQUIRED",
] as const;

export type ReadinessOutcome = (typeof readinessOutcomes)[number];

export const readinessEnvironments = [
  "local",
  "development",
  "staging",
  "production",
] as const;

export type ReadinessEnvironment =
  (typeof readinessEnvironments)[number];
```

Treat the environment list as configuration, not a universal fixed list.
Deployments may use a different allowlist.

## 3. Requirement definition

``` ts
export interface ReadinessRequirement {
  id: string;                    // Stable ID, e.g. "DB-001"
  category: string;              // e.g. "database", "security", "integrations"
  title: string;
  description: string;
  verificationMethod: string;    // Repeatable steps or reference
  critical: boolean;
  active: boolean;
  sourcePath: string;            // Version-controlled source reference
  policyVersion: string;         // Version of rules applied to this requirement
  maxAgeHours: number | null;    // Null only when policy explicitly permits no expiry
  createdAt: string;
  updatedAt: string;
}
```

Rules: - `id` is immutable and must never be reused. - Retire
requirements with `active = false`; preserve historical verifications. -
`maxAgeHours` must be positive when set. - `sourcePath` must be a
repository-relative path, not an arbitrary URL. - The source-controlled
catalog owns requirement definitions. Database changes must not silently
bypass code review.

## 4. Verification record

``` ts
export interface ReadinessVerification {
  id: string;                    // UUID
  requirementId: string;
  environment: ReadinessEnvironment;
  status: ReadinessStatus;
  evidenceUri: string | null;    // Reference only; no raw secret-bearing URL
  verificationMethod: string;
  verifiedBy: string | null;     // Trusted internal user ID
  verifiedAt: string | null;     // ISO 8601 UTC
  expiresAt: string | null;      // ISO 8601 UTC
  notes: string | null;          // Sanitized; no secrets or personal data
  createdAt: string;
  requestId: string | null;
}
```

Validation rules: - `PASS` requires `verifiedBy` and `verifiedAt`. - A
critical `PASS` requires evidence unless the policy explicitly allows a
documented exception. - `expiresAt`, if present, must be later than
`verifiedAt`. - `NOT_STARTED` and `IN_PROGRESS` are not passing
outcomes. - `evidenceUri` must use an approved scheme and, when
configured, an allowlisted host. - A verification record is append-only
through ordinary application workflows. - If a result was recorded
incorrectly, create a correction record with an explanation rather than
editing history silently.

## 5. Readiness summary response

``` ts
export interface ReadinessSummary {
  environment: ReadinessEnvironment;
  outcome: ReadinessOutcome;
  policyVersion: string;
  evaluatedAt: string;
  counts: {
    totalActive: number;
    pass: number;
    fail: number;
    blocked: number;
    inProgress: number;
    notStarted: number;
    expired: number;
    missing: number;
  };
  blockers: ReadinessBlocker[];
  warnings: ReadinessBlocker[];
}

export interface ReadinessBlocker {
  requirementId: string;
  title: string;
  category: string;
  critical: boolean;
  reason:
    | "MISSING_VERIFICATION"
    | "NOT_PASSING"
    | "EXPIRED"
    | "REQUIREMENT_DRIFT"
    | "POLICY_ERROR"
    | "EVIDENCE_INVALID";
  lastVerifiedAt: string | null;
  status: ReadinessStatus | null;
}
```

Do not include sensitive notes or unrestricted evidence URLs in this
response. Provide only what the dashboard or gate needs.

## 6. API endpoints

### `GET /api/v1/admin/readiness?environment=staging`

Returns the readiness summary for one allowed environment.

Response: `200` with `ReadinessSummary`.

Possible errors: - `401` unauthenticated; - `403` authenticated but not
an internal admin; - `400` invalid environment or filter; - `503`
registry unavailable or evaluation could not be completed safely.

### `GET /api/v1/admin/readiness/requirements`

Query parameters: - `environment` (optional, allowed enum); - `category`
(optional); - `status` (optional status); - `critical` (optional
boolean); - `cursor` and `limit` for pagination.

Returns paginated requirement definitions plus the current
environment-specific status.

### `GET /api/v1/admin/readiness/requirements/:requirementId/history?environment=staging`

Returns verification history for the specified requirement and
environment, newest first. Validate the ID format and enforce admin
access.

### `POST /api/v1/admin/readiness/requirements/:requirementId/verifications`

Request:

``` json
{
  "environment": "staging",
  "status": "PASS",
  "evidenceUri": "https://ci.example.invalid/runs/12345",
  "verificationMethod": "Ran the documented staging smoke-test suite",
  "verifiedAt": "2026-10-10T12:00:00.000Z",
  "expiresAt": "2026-10-17T12:00:00.000Z",
  "notes": "All required checks passed."
}
```

The server derives `verifiedBy` from the authenticated identity. It must
not trust a client-supplied actor ID. The example URI is illustrative;
production must configure actual approved evidence hosts.

Response: `201` with the created verification and recalculated summary.

Possible errors: - `400` invalid input; - `401` unauthenticated; - `403`
insufficient permissions; - `404` unknown requirement; - `409` stale
catalog or policy conflict; - `422` invalid status/metadata
combination; - `503` database or audit failure.

### `GET /api/v1/admin/readiness/gate?environment=production`

Machine-readable gate result. Protect it with a dedicated CI identity or
workload credential. Do not allow browser users to use a privileged CI
credential.

Example:

``` json
{
  "environment": "production",
  "outcome": "NOT_READY",
  "policyVersion": "1",
  "evaluatedAt": "2026-10-10T12:00:00.000Z",
  "blockingRequirementIds": ["DB-001", "OPS-003"]
}
```

The route returns a non-success HTTP status or explicit non-ready result
for a failed gate according to the CI integration contract. Database or
policy errors must fail the gate.

## 7. Error envelope

``` ts
export interface ApiError {
  error: {
    code:
      | "UNAUTHENTICATED"
      | "FORBIDDEN"
      | "VALIDATION_ERROR"
      | "NOT_FOUND"
      | "CONFLICT"
      | "READINESS_UNAVAILABLE"
      | "INTERNAL_ERROR";
    message: string;
    requestId: string;
  };
}
```

Return safe, actionable messages. Do not expose SQL, stack traces,
internal secrets, or private verification notes in error responses.

## 8. Audit event

``` ts
export interface ReadinessAuditEvent {
  id: string;
  actorId: string | null;
  action: string;                // e.g. "VERIFICATION_CREATED"
  targetType: string;            // e.g. "readiness_verification"
  targetId: string;
  environment: string | null;
  requestId: string | null;
  occurredAt: string;
  metadata: Record<string, string | number | boolean | null>;
}
```

Audit metadata must be allowlisted. Do not copy full request bodies,
authentication headers, evidence contents, or arbitrary notes into the
audit record.

## 9. Readiness evaluation rules

For each active requirement: 1. Select the latest verification
applicable to the requested environment. 2. Validate that the record
matches the current requirement and policy. 3. Determine whether the
result has expired using an injected clock. 4. Treat missing, invalid,
stale, or untrusted data as non-passing. 5. If a critical requirement is
non-passing, the overall result is `NOT_READY`, unless a data-integrity
or policy error requires `REVIEW_REQUIRED`. 6. Return warnings for
non-critical failures. 7. Return `READY` only when all active critical
requirements have a valid current pass and no global blocker exists.

When policy data is inconsistent or a required source cannot be
evaluated, use `REVIEW_REQUIRED` and make the release gate fail.

## 10. Versioning

-   Version the API under `/api/v1`.
-   Version the readiness policy independently.
-   A requirement definition change that affects the meaning of a check
    must invalidate or re-review prior verification as appropriate.
-   Include `policyVersion` in every summary and gate response.
-   Do not infer that an old pass remains valid after the verification
    procedure materially changes.

## 11. Execution and telemetry contracts

These contracts extend the readiness API with runtime execution concepts. They are illustrative TypeScript contracts; implement runtime validation before accepting data.

### Execution states

```ts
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

export type ExecutionFailureClass =
  | "RETRYABLE"
  | "NON_RETRYABLE"
  | "OUTCOME_UNKNOWN";
```

### Platform adapter descriptor

```ts
export interface PlatformAdapterDescriptor {
  adapterId: string;
  adapterVersion: string;
  platformId: string;
  supportedCapabilities: Array<
    "JOB_DISCOVERY" | "FIELD_MAPPING" | "AUTOFILL" | "AUTHORIZED_SUBMISSION"
  >;
  integrationMode: "DOCUMENTED_API" | "USER_CONTROLLED_BROWSER";
  authorizationReference: string;
  lastVerifiedAt: string | null;
  supportStatus: "SUPPORTED" | "DEGRADED" | "DISABLED" | "USER_GUIDED_ONLY";
}
```

Do not expose internal credentials or unrestricted evidence URLs through this descriptor. `authorizationReference` should point to a policy/document identifier, not contain a secret.

### Execution attempt

```ts
export interface ExecutionAttempt {
  id: string;
  applicationId: string;
  adapterId: string;
  adapterVersion: string;
  environment: ReadinessEnvironment;
  state: ExecutionState;
  idempotencyKey: string;
  attemptNumber: number;
  startedAt: string | null;
  completedAt: string | null;
  failureClass: ExecutionFailureClass | null;
  errorCode: string | null;
  confirmationType: string | null;
  confirmationReference: string | null;
  requestId: string | null;
  createdAt: string;
}
```

The confirmation reference must be sanitized and must not contain authentication tokens, session identifiers, or sensitive query parameters. The database should enforce idempotency uniqueness for the intended scope.

### Execution event

```ts
export interface ExecutionEvent {
  id: string;
  executionAttemptId: string;
  eventType: string;
  fromState: ExecutionState | null;
  toState: ExecutionState | null;
  occurredAt: string;
  requestId: string | null;
  metadata: Record<string, string | number | boolean | null>;
}
```

Metadata must be allowlisted. Do not store raw DOM, full form values, CV text, passwords, cookies, or tokens.

### Telemetry event

```ts
export type ExecutionOutcomeCode =
  | "SUCCESS_CONFIRMED"
  | "PARTIAL_FILL"
  | "DOM_MISMATCH"
  | "BLOCKED_BY_CHALLENGE"
  | "VALIDATION_ERROR"
  | "RATE_LIMITED"
  | "FAILED"
  | "SUBMISSION_UNKNOWN";

export interface AdapterTelemetryEvent {
  eventId: string;
  adapterId: string;
  adapterVersion: string;
  outcome: ExecutionOutcomeCode;
  occurredAt: string;
  requestId: string | null;
  durationMs: number | null;
  errorCode: string | null;
  environment: ReadinessEnvironment;
}
```

Telemetry schemas should reject unexpected fields where practical, enforce payload-size limits, and validate timestamps and identifiers. A telemetry event is a report, not proof of readiness or proof of successful submission.

## 12. Additional API contracts

Suggested endpoints, to be aligned with the existing application API:

- `POST /api/v1/applications/:applicationId/executions` — request an authorized execution; require authentication, policy validation, and an idempotency key.
- `GET /api/v1/executions/:executionId` — read state and sanitized event history for an authorized owner/admin.
- `POST /api/v1/executions/:executionId/cancel` — request cancellation where supported.
- `POST /api/v1/telemetry/execution-events` — accept validated, rate-limited telemetry; never accept readiness status updates from a browser client.
- `GET /api/v1/admin/adapters/health` — internal-admin-only adapter health summary with sample sizes and time windows.

Do not expose arbitrary cross-user execution IDs. Enforce ownership checks on every request and internal-admin access separately.

## 13. AI answer provenance

For generated application answers, keep an internal provenance record with:
- the profile fact IDs or approved source fields used;
- the model/provider and prompt-template version where policy permits;
- validation result and unsupported-claim flags;
- whether the user edited or approved the answer;
- the final answer only where retention is necessary and permitted.

Avoid duplicating sensitive profile information in logs. A schema-valid answer can still be false; factual support and user review remain separate checks.


## 14. Instant Apply contracts (proposed; not implemented)

These are feature-level design contracts. Before implementation, reconcile enum names, ID types and validation conventions with existing `packages/contracts` and current runtime schemas. Do not duplicate existing application, generated-material or execution types.

### 14.1 Intake and extension snapshot

```ts
export type InstantApplyEntryPoint =
  | "URL_LAUNCHER"
  | "BROWSER_EXTENSION"
  | "DASHBOARD";

export interface JobPageSnapshotV1 {
  schemaVersion: 1;
  pageUrl: string;
  capturedAt: string;
  title?: string;
  company?: string;
  location?: string;
  descriptionText: string;
  structuredData?: unknown; // bounded and validated at the server boundary
}

export interface InstantApplyIntakeRequest {
  sourceUrl: string;
  entryPoint: InstantApplyEntryPoint;
  pageSnapshot?: JobPageSnapshotV1 | null;
  consent: {
    processJobPage: true;
    useProfileForTailoring: boolean;
    policyVersion: string;
  };
}
```

The server derives tenant and user from the authenticated session. These fields must not be accepted from the client.

### 14.2 Preparation states

```ts
export const instantApplySessionStates = [
  "RECEIVED",
  "EXTRACTING",
  "EXTRACTED",
  "ANALYZING",
  "GENERATING",
  "READY_FOR_REVIEW",
  "NEEDS_USER_INPUT",
  "BLOCKED",
  "FAILED",
  "CANCELLED",
  "EXPIRED"
] as const;

export type InstantApplySessionState =
  (typeof instantApplySessionStates)[number];
```

Session preparation is separate from application and execution states already defined elsewhere in this schema.

### 14.3 Normalized job

```ts
export interface NormalizedJob {
  title: string;
  company: string | null;
  location: string | null;
  workMode: "REMOTE" | "HYBRID" | "ONSITE" | "UNKNOWN";
  employmentType: string | null;
  seniority: string | null;
  description: string;
  responsibilities: string[];
  requiredSkills: string[];
  preferredSkills: string[];
  qualifications: string[];
  experienceRequirements: string[];
  applicationUrl: string;
  source: {
    hostname: string;
    extractionMethod: string;
    extractedAt: string;
    contentHash: string;
  };
}
```

Unknown facts remain null/empty. The normalized payload must retain extraction provenance and warnings.

### 14.4 Evidence classification

Matching should distinguish:
- `VERIFIED_MATCH`: supported by approved candidate facts.
- `NOT_EVIDENCED`: not found in available candidate data; not proof of absence.
- `CONFIRMED_GAP`: candidate-confirmed missing requirement.

Scores remain advisory and explainable. Do not infer protected attributes.

### 14.5 Consent scopes

Proposed scopes: `PROCESS_JOB_PAGE`, `USE_PROFILE_FOR_TAILORING`, `GENERATE_MATERIALS`, `OPEN_EMPLOYER_SITE`, `PREFILL_FIELDS`, `SUBMIT_APPLICATION`.

Consent is application/session-scoped, versioned, expiring and revocable. Granting one scope does not grant another.

### 14.6 Adapter capability rules

Extraction, prefill and submission are independent capabilities. A supported adapter must declare its state/version, allowed domains, authorization basis, capabilities, limitations and confirmation signals. The existing `manual-web` adapter remains user-guided and non-submitting.

See `docs/instant-apply.md` for API proposals and `docs/instant-apply-security.md` for security requirements.

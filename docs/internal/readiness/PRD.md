# JobPilot Launch Readiness Registry --- Product Requirements Document

**Status:** Draft for implementation\
**Product:** JobPilot\
**Feature:** Internal launch-readiness registry and dashboard\
**Owner:** JobPilot Engineering\
**Decision:** Internal-admin-only for MVP

## 1. Summary

The Launch Readiness Registry gives JobPilot's internal team one
auditable place to define launch requirements, record verification
results, attach safe evidence references, and determine whether an
environment is eligible for release.

The registry complements---but does not replace---source-controlled
engineering checklists. Markdown documents define requirements and
repeatable verification procedures; PostgreSQL stores
environment-specific verification records and evidence metadata; the
dashboard makes current status and blockers visible.

A checked box in a document is not proof that a control passed. A
requirement is considered verified only when an authorized reviewer
records a passing result with the required metadata and evidence.

## 2. Problem

Launch checklists can become unreliable when: - checked boxes have no
reproducible evidence; - different environments have different
configuration or provider status; - status is duplicated across
documents, spreadsheets, and chat; - failed or expired checks are not
visible to release decision-makers; - changes to a requirement are not
connected to previous verification records; - sensitive information is
pasted into evidence or logs.

JobPilot needs an auditable, fail-visible process for readiness
decisions.

## 3. Goals

1.  Maintain a canonical, version-controlled list of readiness
    requirements.
2.  Track verification per environment (for example, `local`, `staging`,
    `production`).
3.  Require authenticated internal administrators to record and review
    verification results.
4.  Show failures, blockers, missing checks, and expired evidence
    clearly.
5.  Prevent a release from being marked ready while critical
    requirements are missing, failing, blocked, in progress, or expired.
6.  Keep an audit trail of who changed a result and when.
7.  Make status reproducible through documented verification methods and
    evidence references.
8.  Avoid storing secrets, private CVs, access tokens, or unnecessary
    personal data in the registry.

## 4. Non-goals for MVP

-   Tenant-facing readiness dashboards.
-   Automatically asserting that a third-party provider is healthy
    without a trusted verification integration.
-   Replacing CI, deployment health checks, incident management, or
    security testing.
-   Automatically changing production configuration.
-   Storing raw logs, screenshots, documents, or secrets directly in
    verification notes.
-   Treating a green dashboard as a guarantee that the system can handle
    a particular traffic level.
-   Automatically approving a release solely because all non-critical
    checks pass.

## 5. Users and permissions

### Internal administrator

-   View requirements and verification history across environments.
-   Create, edit, activate, and retire requirements.
-   Record verification outcomes and safe evidence references.
-   Review blockers and readiness summaries.
-   View audit history.

### Read-only internal reviewer (optional MVP extension)

-   View status, evidence references, and history.
-   Cannot alter requirements or verification outcomes.

### Tenant user

-   No access to the readiness registry in MVP.

Access must be enforced on the server, not only by hiding UI routes. The
default is deny. Only explicitly authorized internal identities may
access admin APIs or pages.

## 6. Core concepts

-   **Requirement:** Stable, source-controlled readiness criterion with
    a durable ID such as `DB-001`.
-   **Verification:** An environment-specific record of a check
    performed at a particular time.
-   **Evidence reference:** A URI or identifier pointing to a safe
    artifact or CI run. The artifact itself may live elsewhere in an
    access-controlled system.
-   **Critical requirement:** A requirement that must be currently
    passing for the target environment to be considered ready.
-   **Freshness:** Whether the verification is still valid according to
    its expiry policy.
-   **Readiness result:** A computed summary based on active
    requirements and the latest applicable verification for the selected
    environment.

## 7. Functional requirements

### FR-1: Requirement catalog

-   Every requirement has a stable unique ID, category, title,
    description, criticality, verification method, active state, and
    source path.
-   IDs must not be reused after a requirement is retired.
-   Requirements can be retired instead of hard-deleted so historical
    records remain meaningful.
-   Changes to verification criteria must be reviewed in version
    control.

### FR-2: Verification records

-   Record the requirement, environment, outcome, verifier, verification
    time, optional expiry, safe evidence reference, and notes.
-   Supported outcomes: `NOT_STARTED`, `IN_PROGRESS`, `PASS`, `FAIL`,
    `BLOCKED`.
-   A `PASS` requires a verifier and verification timestamp; critical
    checks should also require an evidence reference or an explicitly
    approved exception.
-   Each verification is an append-only event for normal workflow.
    Corrections create a new record rather than silently overwriting
    history.
-   Do not allow users to backdate records without a recorded reason and
    elevated permission.

### FR-3: Dashboard

-   Filter by environment, category, criticality, and status.
-   Show counts for passing, failing, blocked, in-progress, missing, and
    expired checks.
-   Show critical blockers prominently, including the requirement ID and
    latest verification details.
-   Show when the dashboard's readiness calculation was evaluated.
-   Clearly distinguish "not verified" from "failed."

### FR-4: Readiness calculation

For an environment, calculate readiness from all active requirements and
the latest valid verification for each requirement: - `READY`: every
active critical requirement has a current `PASS`, and no policy-defined
global blocker exists. - `NOT_READY`: one or more active critical
requirements are missing, non-passing, or expired. - `REVIEW_REQUIRED`:
verification data is inconsistent, stale policy metadata is missing, or
an exception requires human review. - Non-critical failures remain
visible and may still block a release if the release policy says so.

Readiness is a policy result, not a guarantee of security, availability,
or capacity.

### FR-5: Evidence handling

-   Store only an evidence URI or reference, not arbitrary file contents
    in the database.
-   Evidence references must be access-controlled and must not contain
    credentials or sensitive query parameters.
-   Notes must warn users not to paste secrets, private CVs,
    authentication cookies, or personal data.
-   If file uploads are added later, use private object storage,
    content-type and size validation, malware scanning where feasible,
    and short-lived authorized links.

### FR-6: Auditability

-   Record actor, action, target, timestamp, and correlation/request ID
    for administrative changes.
-   Audit records must not include secrets or full sensitive payloads.
-   Deletion of audit records through the application is prohibited.
-   Log failed access attempts in a privacy-conscious way.

### FR-7: Release gate

-   Provide a machine-readable readiness summary for CI or a release
    workflow.
-   The gate must fail closed when required status data is unavailable
    or malformed.
-   Gate behavior and the set of blocking requirements must be
    version-controlled.
-   A human release approval may still be required even when the
    readiness result is `READY`.

### FR-8: Reliability and errors

-   Validation errors must be explicit.
-   Database or evidence-provider failures must never be reported as a
    passing result.
-   API responses must distinguish authorization failures, invalid
    input, missing records, conflicts, and server failures.
-   All mutating operations must be traceable.

## 8. Non-functional requirements

### Security

-   Authenticated internal access only.
-   Server-side authorization on every endpoint and mutation.
-   Least-privilege database access and tenant data isolation for the
    wider JobPilot platform.
-   Parameterized database queries and validated inputs.
-   CSRF protections appropriate to the chosen session/authentication
    model.
-   Rate limits for sensitive admin endpoints.
-   No secrets in browser bundles, logs, evidence fields, or source
    control.

### Performance

-   Dashboard summary should target p95 under 500 ms under normal
    expected admin load, excluding slow external evidence lookups.
-   The dashboard should not call third-party providers synchronously
    for every page render.
-   Add indexes for environment, requirement, status, and verification
    time.
-   Validate actual performance with measurements; these targets are not
    capacity guarantees.

### Availability and recovery

-   Registry data is backed up with the main PostgreSQL database.
-   Migrations are forward-only by default and tested against a clean
    database and a representative existing database.
-   If the registry is unavailable, the release gate fails closed rather
    than assuming readiness.

### Accessibility and usability

-   Keyboard-operable filters and actions.
-   Text labels and icons for statuses; color must not be the only
    status signal.
-   Clear empty, loading, stale, error, and permission-denied states.
-   Confirm destructive or irreversible actions.

## 9. Data and status rules

-   Requirement IDs are stable and human-readable.
-   Verification history is preserved.
-   The latest record is not necessarily valid: expired evidence or a
    superseded requirement version must not count as current.
-   Every status summary must identify its environment and policy
    version.
-   A failed or blocked critical requirement makes the environment
    `NOT_READY`.
-   Missing data is not equivalent to success.
-   External provider checks must include source, timestamp, and
    validity period.

## 10. MVP scope

Included: - Requirement catalog seeded from version-controlled
definitions. - PostgreSQL tables for requirements, verification history,
and audit events. - Internal-admin authorization. - Dashboard and
requirement detail/history view. - Create verification record and review
history. - Environment filter. - Computed readiness status and critical
blocker list. - Automated tests for authorization, readiness
calculations, and audit behavior. - CI/release-gate endpoint or command.

Deferred: - Tenant-specific readiness. - Direct integrations with every
job provider, AI provider, hosting provider, or storage service. -
Uploading evidence files directly through the dashboard. - Custom
workflow builder and configurable approval chains. - Notifications and
scheduled evidence-expiry reminders.

## 11. Acceptance criteria

1.  An unauthenticated request to any admin readiness route is rejected.
2.  A normal tenant user cannot access or mutate readiness data.
3.  A critical requirement with no verification is reported as missing
    and blocks readiness.
4.  A critical requirement with `FAIL`, `BLOCKED`, `IN_PROGRESS`, or
    expired `PASS` blocks readiness.
5.  A current `PASS` with required metadata is accepted.
6.  The dashboard and release gate return the same result for the same
    environment and policy version.
7.  Every mutation records an audit event with actor and timestamp.
8.  Verification history cannot be silently overwritten or deleted
    through normal application actions.
9.  Invalid status values and malformed IDs are rejected by schema
    validation.
10. Database errors, timeouts, or missing policy data never produce a
    false `READY`.
11. Evidence fields reject unsafe schemes and document the prohibition
    on secrets.
12. Integration and security tests cover role enforcement,
    cross-environment filtering, stale evidence, and release-gate
    behavior.

## 12. Risks and mitigations

  -----------------------------------------------------------------------
  Risk                                Mitigation
  ----------------------------------- -----------------------------------
  A user marks a check passed without Require method, verifier,
  doing the work                      timestamp, and evidence; retain
                                      audit history; use CI integrations
                                      for objective checks

  Status becomes stale                Expiry policies and visible stale
                                      states; scheduled reminders can be
                                      added later

  Registry diverges from              Stable IDs, seeded catalog, source
  source-controlled requirements      paths, and CI drift checks

  Sensitive data is pasted into       UI warnings, URI validation,
  evidence                            limited notes, log redaction, and
                                      access controls

  Dashboard says ready while an       Readiness is scoped and time-bound;
  external service is down            provider integrations must report
                                      freshness; retain separate runtime
                                      monitoring

  Release gate fails open             Fail-closed behavior and explicit
                                      tests
  -----------------------------------------------------------------------

## 13. Delivery plan

1.  Agree on stable requirement IDs, categories, and blocking policy.
2.  Add database migration and typed contracts.
3.  Implement readiness calculation as a pure, unit-tested domain
    function.
4.  Implement server-side authorization and APIs.
5.  Build dashboard and history views.
6.  Add audit logging and evidence validation.
7.  Add CI/release-gate integration.
8.  Run security, migration, and integration tests.
9.  Pilot in staging before using it as a production release gate.

## 14. Open decisions

-   Which identity provider or existing JobPilot admin role is
    authoritative?
-   Which checks require evidence for every pass versus allowing a
    documented exception?
-   What is the maximum age for each class of verification?
-   Should a release require a separate human approval after the gate
    passes?
-   Which CI provider and artifact URI formats should be allowed?

## 15. Job application execution reliability and safety

This section extends the readiness registry requirements to cover JobPilot's application-execution workflows. The readiness registry remains a release-governance feature; it does not replace runtime monitoring.

### Product principles
- Prefer documented, authorized integrations and user-controlled browser autofill.
- Separate preparing an application from submitting it.
- Use only user-provided or verified profile facts in generated answers.
- Pause when the platform presents a CAPTCHA, access restriction, unsupported step, or sensitive question requiring user judgment.
- Never report an application as submitted without reliable confirmation.
- Never blindly retry a submission whose outcome is unknown.

### Additional functional requirements

**FR-9: Supported-platform policy**
- Every adapter declares its supported capabilities, authorization basis, known limitations, and current health state.
- Unsupported or unverified workflows must be blocked or switched to user-guided mode.
- Private endpoint reverse-engineering, CAPTCHA-solving services, and fingerprint-evasion mechanisms are not supported execution strategies.

**FR-10: Profile-grounded answer generation**
- AI-generated answers must be grounded in approved profile facts and the relevant job description.
- The system must distinguish known facts, user-confirmed facts, and unknown facts.
- If the system cannot answer truthfully from available information, it must ask the user or mark the field `NEEDS_REVIEW` rather than inventing an answer.
- Zod or equivalent schema validation verifies structure only; it must not be treated as proof of factual accuracy.

**FR-11: Explicit execution lifecycle**
- Track at least `READY`, `QUEUED`, `RUNNING`, `NEEDS_REVIEW`, `BLOCKED`, `SUBMITTED`, `FAILED`, `CANCELLED`, and `SUBMISSION_UNKNOWN`.
- Record transitions and attempts as durable events.
- `SUBMITTED` requires a trusted confirmation signal defined by the adapter contract.
- `SUBMISSION_UNKNOWN` must not automatically transition back to `QUEUED`; verification or user review is required first.

**FR-12: Idempotency and retry safety**
- Every submission intent receives an idempotency key scoped to the user/application and target platform.
- Duplicate requests with the same key must not create parallel submission attempts.
- Retry policies must classify failures as retryable, non-retryable, or outcome-unknown.
- Do not retry after a submit action if the remote outcome cannot be established.

**FR-13: Runtime telemetry**
- Record structured execution outcomes such as `SUCCESS_CONFIRMED`, `PARTIAL_FILL`, `DOM_MISMATCH`, `BLOCKED_BY_CHALLENGE`, `VALIDATION_ERROR`, `RATE_LIMITED`, `FAILED`, and `SUBMISSION_UNKNOWN`.
- Telemetry must include adapter version, event time, correlation ID, and a sanitized error category.
- Telemetry must exclude passwords, session cookies, access tokens, raw form contents, CV text, and unnecessary personal data.
- Apply authentication, validation, rate limiting, and retention controls to telemetry ingestion.

**FR-14: Adapter health**
- Track per-adapter last verified time, error rates, confirmation rates, sample counts, and current support status.
- Low sample sizes must be visible; a percentage without a denominator is insufficient.
- A material increase in errors may disable an adapter or downgrade it to user-guided mode according to policy.
- Runtime health signals may create readiness warnings or trigger re-verification; they must not silently rewrite verification history.

### Additional acceptance criteria
1. An answer unsupported by the user's approved profile is not submitted automatically.
2. A CAPTCHA or access restriction pauses execution and offers a user handoff; the system does not attempt to solve or bypass it.
3. A form-fill success is not counted as a confirmed application submission.
4. A network timeout after the submit action results in `SUBMISSION_UNKNOWN` unless a trusted confirmation resolves it.
5. Duplicate execution requests are protected by idempotency controls.
6. Telemetry rejects malformed events and redacts sensitive values.
7. Adapter health metrics include numerator, denominator, time window, and adapter version.
8. A broken or unsupported adapter cannot be marked ready without a new verification under the current policy.

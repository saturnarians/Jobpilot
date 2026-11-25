# JobPilot API Contract

**Status:** Implemented API inventory and change contract  
**Last reviewed:** 2026-10-19  
**Source of truth for runtime behavior:** `apps/api/src/server.ts`, domain packages, and tests. This document describes the current implementation; it does not imply that planned integrations or production gates are complete.

## 1. Contract rules

1. Keep HTTP transport concerns in `apps/api/src/server.ts`; keep business rules in domain packages.
2. Treat this document as the human-readable API contract. When a route changes, update this file and its tests in the same change.
3. Do not invent routes or response fields. Verify actual implementation and tests before documenting a feature as available.
4. Use explicit `/api/v1` versioning. Breaking changes require a versioning decision rather than silently changing existing consumers.
5. JSON success responses generally use `{ "data": ... }`. Paginated job search additionally returns `pagination`. Errors use `{ "error": { "code": "...", "message": "..." } }`.
6. Timestamps are ISO-8601 strings in UTC. IDs are opaque strings; clients must not infer internal database structure from them.
7. Authenticated writes must enforce user and tenant ownership on the server. Never trust a user/tenant ID supplied by a client as proof of ownership.
8. Use parameterized database statements, bounded inputs, least-privilege authorization, rate limits where appropriate, and audit events for consequential actions.
9. Do not log passwords, session cookies, one-time tokens, CV contents, or provider secrets.
10. Job descriptions and external page content are untrusted data. They cannot override application policy or request secrets.

## 2. Base URLs and authentication

- Local API: `http://127.0.0.1:3000` by default.
- Health endpoints: `GET /health` and `GET /ready`.
- Application API prefix: `/api/v1`.
- Browser authentication uses the `jobpilot_session` HttpOnly cookie. It is SameSite=Strict and Secure in production.
- Cookie-authenticated state-changing requests validate the request Origin. Production requires `APP_ORIGIN`.
- Development-only identity shim: `x-dev-user-id` may be accepted outside production when `ENABLE_DEV_AUTH` is not `false`. It is not authentication and must never be enabled in production.
- Admin source-health access additionally requires `x-admin-token` matching the server-side `JOBPILOT_ADMIN_TOKEN`. Never put this token in browser code.

## 3. Standard error envelope

```json
{
  "error": {
    "code": "VALIDATION",
    "message": "A safe, user-readable explanation."
  }
}
```

Known codes include `AUTH_REQUIRED`, `SESSION_INVALID`, `CSRF_REJECTED`, `VALIDATION`, `TOKEN_INVALID`, `EMAIL_TAKEN`, `NOT_FOUND`, `CONSENT_REQUIRED`, `RATE_LIMITED`, `BODY_TOO_LARGE`, `INVALID_JSON`, `SCANNER_UNAVAILABLE`, `INFECTED`, `CONFLICT` (domain-specific), and `INTERNAL_ERROR`. Exact status mappings are implemented in the API server and domain error handlers; clients should branch on stable codes, not message text. Rate-limited responses include `Retry-After`.

## 4. Endpoint inventory

### Health

| Method and path | Auth | Success |
|---|---|---|
| `GET /health` | No | `200 { status: "ok", service: "jobpilot-api" }` |
| `GET /ready` | No | `200` when database query succeeds; otherwise `503` |

### Identity and session

| Method and path | Request | Success |
|---|---|---|
| `POST /api/v1/auth/register` | `{ email, password }` | `201 { data: { userId, tenantId, verificationRequired } }`; development may include a one-time verification token |
| `POST /api/v1/auth/verify-email` | `{ token }` | `200 { data: { verified: true } }` |
| `POST /api/v1/auth/verification/resend` | `{ email }` | `202 { data: { accepted: true } }`; development may expose a test token |
| `POST /api/v1/auth/login` | `{ email, password }` | `200 { data: { userId, tenantId, expiresAt } }` and sets session cookie |
| `POST /api/v1/auth/password-reset/request` | `{ email }` | `202 { data: { accepted: true } }`; response is generic to avoid account enumeration |
| `POST /api/v1/auth/password-reset/confirm` | `{ token, password }` | `200 { data: { passwordReset: true, sessionsRevoked: true } }` |
| `POST /api/v1/auth/renew` | Session cookie | `200 { data: { userId, tenantId, expiresAt } }`; rotates session |
| `POST /api/v1/auth/logout` | Session cookie optional | `200 { data: { loggedOut: true } }`; clears cookie |
| `GET /api/v1/auth/me` | Session cookie | `200 { data: { userId, tenantId, expiresAt } }` |

Identity constraints:
- Email must be valid and normalized; password length is 12–256 characters.
- Email verification is required before login.
- Verification and reset tokens are one-time and expire.
- Password reset revokes active sessions.
- Never return a raw session token in JSON.

### Profile facts and CV documents

| Method and path | Request | Success |
|---|---|---|
| `GET /api/v1/profile/facts` | — | `200 { data: ProfileFact[] }` |
| `POST /api/v1/profile/facts` | `{ key, value, source? }` | `201 { data: ProfileFact }` |
| `GET /api/v1/profile/cv` | — | `200 { data: CvDocument[] }` |
| `POST /api/v1/profile/cv` | Raw file bytes; `Content-Type` PDF/DOCX MIME and `x-file-name` headers | `201 { data: CvDocument }` |
| `DELETE /api/v1/profile/cv/:id` | — | `200 { data: { deleted: true } }` |

- Profile fact shape: `{ id, key, value, source, verified, createdAt, updatedAt }`.
- Updating a fact resets `verified` to `false`; do not treat user-entered facts as verified credentials.
- CV uploads are limited to 5 MiB, PDF or DOCX, validated against file signatures/structure and stored under random keys in private storage.
- Production upload fails closed if ClamAV is unavailable or reports an infected file.
- CV metadata and file operations must be scoped to the authenticated user and tenant. Do not expose private file paths.

### Job discovery and saved jobs

| Method and path | Request | Success |
|---|---|---|
| `GET /api/v1/jobs` | Query params: `query`, `location`, `workMode`, `limit`, `offset` | `200 { data: Job[], pagination: { limit, offset, total, hasMore } }` |
| `GET /api/v1/jobs/:id` | — | `200 { data: Job }` |
| `POST /api/v1/jobs/:id/save` | — | `201 { data: { jobId, status: "SAVED" } }` |
| `GET /api/v1/jobs/saved` | Optional `status=SAVED\|APPLIED\|DISMISSED` | `200 { data: SavedJob[] }` |
| `PATCH /api/v1/jobs/:id/save` | `{ status: "SAVED"\|"APPLIED"\|"DISMISSED" }` | `200 { data: { jobId, status } }` |
| `DELETE /api/v1/jobs/:id/save` | — | `200 { data: { deleted: true } }` |

- `workMode` accepts `REMOTE`, `HYBRID`, `ONSITE`, or `UNKNOWN`.
- Search defaults to 20 records and is bounded to 1–50 per page; offset is bounded.
- Job responses include source attribution and source URLs where available.
- The API only exposes active normalized jobs. A working route does not mean any third-party source is approved or enabled.
- Job listing endpoints currently pass through the API's authentication gate. Do not describe them as anonymous/public endpoints.

### Matching, draft materials, and user-guided preparation

| Method and path | Request | Success |
|---|---|---|
| `POST /api/v1/jobs/:id/match` | `{ keywords?, preferredLocations?, preferredWorkModes? }` | `200 { data: MatchResult }` |
| `POST /api/v1/jobs/:id/draft-materials` | No required body | `201 { data: DraftMaterial }` |
| `GET /api/v1/materials` | — | `200 { data: Material[] }` |
| `PATCH /api/v1/materials/:id/review` | `{ status: "APPROVED"\|"REJECTED" }` | `200 { data: { id, reviewStatus } }` |
| `POST /api/v1/jobs/:id/prepare` | `{ consent: true }` | `200 { data: PreparationResult }` |

Contract and safety rules:
- Matching is an explainable baseline, not a hiring prediction or guarantee.
- Drafts must be grounded in user-provided profile facts and retain claim provenance/warnings. Do not invent qualifications, employment history, eligibility, or experience.
- Draft review status starts at `NEEDS_USER_REVIEW`; user review is required before use.
- Preparation requires explicit `consent: true`, creates/reuses an application record, and records an audit event.
- The current `manual-web` adapter only returns the employer application URL and a user handoff. `automatedSubmission` is `false`; this endpoint does not fill or submit employer forms.
- Never blindly retry a submission whose outcome is unknown. Do not bypass CAPTCHA, MFA, access controls, rate limits, or use private undocumented submission endpoints.

### Application tracking

| Method and path | Request | Success |
|---|---|---|
| `GET /api/v1/applications` | — | `200 { data: Application[] }` |
| `POST /api/v1/applications` | `{ jobTitle, companyName }`; optional `Idempotency-Key` header | `201 { data: Application }` |
| `GET /api/v1/applications/:id` | — | `200 { data: Application }` |
| `PATCH /api/v1/applications/:id/status` | `{ status }` | `200 { data: Application }` |

- Validate status against `packages/contracts/src/application.ts`; do not create a second enum in clients.
- Idempotency keys are scoped by user and tenant. Reusing a key with a different payload must fail with a conflict.
- All reads and transitions must be owner/tenant scoped. A caller must not learn whether another tenant owns a record.

### Internal source health

| Method and path | Auth | Success |
|---|---|---|
| `GET /api/v1/admin/job-sources/health` | Configured `x-admin-token` | `200 { data: SourceHealth[] }` |

This is an internal operational endpoint. Keep the token in server-side secrets and do not expose it to browser clients.

## 5. Cross-cutting requirements for new endpoints

Every new endpoint must define and test:
- Method, path, authentication/authorization, request schema, response schema, error codes, and rate/size bounds.
- Tenant and owner isolation, including negative tests for cross-tenant access.
- Input normalization and validation at the boundary; domain validation remains in the domain layer.
- Idempotency for retryable side-effecting operations where duplicate execution would cause harm.
- Audit trail and explicit consent for consequential external actions.
- Safe failure behavior, including cancellation and unknown external outcomes.
- Logging that is useful but redacts secrets and sensitive personal data.
- Tests for success, invalid input, unauthenticated access, unauthorized ownership, not-found cases, and provider failures where relevant.

## 6. How to change the contract

1. Read `docs/index.md` and the relevant domain/architecture documents first.
2. Inspect the route and domain implementation; do not infer behavior from a planned design.
3. Update this file, source types/schemas, and automated tests in the same change.
4. Run the required checks from `package.json` and report exact commands/results.
5. Update `memory.md` and `PHASES.md` only with verified work and evidence.
6. If behavior is planned but not implemented, label it **Proposed** or **Blocked**; do not list it as a live endpoint.

## 7. Proposed interview-outcome integration contract (Not implemented)

This section records planned API behavior only. These endpoints are **not live** and must not be added to the endpoint inventory above until routes, schemas, authorization, and tests exist.

Proposed route families:
- Provider connection lifecycle and status for Gmail and Outlook/Microsoft Graph.
- Explicit or scheduled mailbox sync status and safe sync errors.
- User-scoped detected outcome events and review suggestions.
- Correction operations: confirm, change outcome, relink to an application, dismiss as false positive, or delete.
- Optional sync trigger with bounded work and idempotent behavior.

Contract requirements:
1. Use separate Gmail and Outlook adapters behind a provider-neutral domain interface.
2. Require explicit OAuth consent with least-privilege scopes. Keep provider tokens server-side, encrypted at rest, revocable, and absent from logs/client responses.
3. Scope every connection, message reference, application, and outcome event to the authenticated user and tenant; add cross-tenant negative tests.
4. Automatically record only events that pass a versioned high-confidence policy. Lower-confidence or ambiguous detections become suggestions for review.
5. Store minimal provenance (provider, stable provider message/thread reference or privacy-preserving identifier, timestamps, classifier/policy version, confidence, and matched application); do not store full email bodies by default.
6. Enforce idempotency for repeated syncs and message reprocessing. Keep application submission confirmation separate from recruiter/interview outcomes.
7. Corrections must be authorized, auditable, and reflected in interview-yield metrics. Provide safe manual fallback if sync is unavailable.
8. Define retention/deletion, disconnect/revocation, rate/size limits, error codes, and observability before production.
9. Test with fixtures/mock provider servers first. Real-provider rollout requires OAuth/provider verification, privacy/security review, and controlled end-to-end evidence.

Do not report the proposed integration as implemented until the route inventory, source schemas, tests, and verified provider flows support that claim.

## 8. Implemented outcome-event management endpoints

These routes manage already-detected outcome events. They do **not** connect to Gmail/Outlook or expose a public detection-ingestion endpoint.

| Method and path | Auth | Request | Success |
|---|---|---|---|
| `GET /api/v1/outcomes` | Signed-in user | — | `200 { data: ApplicationOutcomeEvent[] }` |
| `PATCH /api/v1/outcomes/:id` | Signed-in owner | `{ outcomeType, applicationId?, reason }` | `200 { data: ApplicationOutcomeEvent }` |
| `POST /api/v1/outcomes/:id/dismiss` | Signed-in owner | `{ reason }` | `200 { data: { dismissed: true } }` |
| `DELETE /api/v1/outcomes/:id` | Signed-in owner | `{ reason }` | `200 { data: { deleted: true } }` |

- Outcomes are scoped to authenticated user and tenant. A user cannot relink an event to another user's application.
- Corrections reject `AMBIGUOUS` as a final outcome. Dismissal/deletion/correction require a reason and write an audit record.
- Deletion is a soft delete (`status: DELETED`) so auditability and duplicate suppression remain intact.
- Trusted server-side adapters may call the internal `OutcomeService.detect` function. The browser cannot submit its own confidence score or claim an outcome was detected by a provider.
- `GMAIL` and `OUTLOOK` event ingestion is not yet connected to real OAuth/mailbox adapters. The outcome routes are management endpoints, not proof of mailbox integration.


## 9. Instant Apply API proposal (not implemented)

The routes in this section are proposed only. They are not part of the current runtime API inventory until matching route handlers, schemas and tests are merged.

### 9.1 Proposed routes

| Method | Route | Purpose |
|---|---|---|
| POST | `/api/v1/instant-apply/intakes` | Create a URL or extension-snapshot intake |
| GET | `/api/v1/instant-apply/sessions/:sessionId` | Read owner-scoped preparation state |
| POST | `/api/v1/instant-apply/sessions/:sessionId/retry` | Retry eligible extraction |
| POST | `/api/v1/instant-apply/sessions/:sessionId/cancel` | Cancel pending preparation |
| GET | `/api/v1/instant-apply/sessions/:sessionId/match` | Read explainable matching |
| POST | `/api/v1/instant-apply/sessions/:sessionId/materials` | Request generation using existing material workflow |
| POST | `/api/v1/applications/:applicationId/executions` | Reuse proposed execution API contract from the execution design |

Existing material list/review routes should be reused where compatible; do not add duplicate routes without inspecting current handlers.

### 9.2 Intake request

```json
{
  "sourceUrl": "https://careers.example/jobs/123",
  "entryPoint": "URL_LAUNCHER",
  "pageSnapshot": null,
  "consent": {
    "processJobPage": true,
    "useProfileForTailoring": true,
    "policyVersion": "1"
  }
}
```

Allowed entry points: `URL_LAUNCHER`, `BROWSER_EXTENSION`, `DASHBOARD`.

The optional extension snapshot must use the versioned, bounded schema in `docs/instant-apply.md`. Do not accept arbitrary unbounded HTML as an intake payload.

Require an `Idempotency-Key` for intake. Bind it to tenant, user, operation and canonical payload hash. Same key/same payload returns the original logical result; same key/different payload returns `409 CONFLICT`.

Return `202 Accepted` only after the intake and durable queue/outbox record are committed. If durable enqueue is not available, return an explicit failure rather than acknowledging work that can be lost.

### 9.3 Session response (illustrative)

```json
{
  "data": {
    "id": "opaque-session-id",
    "status": "READY_FOR_REVIEW",
    "job": {
      "title": "Frontend Developer",
      "company": "Example Company",
      "location": "Remote"
    },
    "match": {
      "scoreBand": "STRONG",
      "matchedRequirements": [],
      "notEvidencedRequirements": [],
      "confirmedGaps": [],
      "warnings": []
    },
    "materials": {
      "resume": "GENERATED",
      "coverLetter": "GENERATED",
      "screeningAnswers": "NEEDS_USER_INPUT"
    }
  }
}
```

### 9.4 Proposed state and errors

Preparation states: `RECEIVED`, `EXTRACTING`, `EXTRACTED`, `ANALYZING`, `GENERATING`, `READY_FOR_REVIEW`, `NEEDS_USER_INPUT`, `BLOCKED`, `FAILED`, `CANCELLED`, `EXPIRED`.

Preparation is separate from the existing application/execution state machine.

Proposed errors: `CONSENT_REQUIRED`, `URL_BLOCKED`, `EXTRACTION_FAILED`, `UNSUPPORTED_PLATFORM`, `CONFLICT`, `RATE_LIMITED`, `NEEDS_USER_INPUT`. Continue using the existing standard error envelope.

### 9.5 Security requirements

- Authentication and CSRF/Origin behavior must match existing API conventions.
- Derive tenant/user from authenticated identity; ignore client-supplied owner IDs.
- Validate URL and snapshot server-side, including SSRF and redirect/DNS controls.
- Enforce owner and tenant scope on session, job snapshot, material and application access.
- Scope consent separately for page processing, profile use, generation, employer handoff, prefill and submission.
- Apply payload bounds, rate limits, idempotency and safe audit logging.
- Do not expose provider secrets, browser cookies, raw CV content or complete form payloads.
- Add unauthenticated, cross-user, cross-tenant, replay, duplicate and failure-path tests.

See `docs/instant-apply.md` and `docs/instant-apply-security.md` for the complete proposal.

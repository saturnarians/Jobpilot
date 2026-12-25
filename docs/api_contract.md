# JobPilot API Contract

**Status:** Implemented API inventory and change contract  
**Last reviewed:** 2026-11-27  
**Current consolidated status:** [`docs/PROJECT_STATUS.md`](PROJECT_STATUS.md). **Source of truth for runtime behavior:** `apps/api/src/routes/` (one file per feature, wired in order by `apps/api/src/server.ts`), domain packages, and tests. This document describes the current implementation; it does not imply that planned integrations or production gates are complete.

## 1. Contract rules

1. Keep HTTP transport concerns in `apps/api/src/routes/` and `apps/api/src/http/` (see `docs/architecture/code-layout.md`); keep business rules in domain packages.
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

Every API response includes an `x-request-id` correlation header. Unhandled server errors return a generic `INTERNAL_ERROR`; server logs retain the request ID and error class, not arbitrary exception messages or stacks that may contain candidate or provider data. Instant Apply extraction retries are limited to three attempts per minute per tenant/user; excess requests return `429 RATE_LIMITED` with a `Retry-After` header.

```json
{
  "error": {
    "code": "VALIDATION",
    "message": "A safe, user-readable explanation."
  }
}
```

Known codes include `AUTH_REQUIRED`, `SESSION_INVALID`, `CSRF_REJECTED`, `VALIDATION`, `TOKEN_INVALID`, `EMAIL_TAKEN`, `NOT_FOUND`, `CONSENT_REQUIRED`, `PROFILE_REQUIRED`, `PROFILE_VERSION_MISMATCH`, `GENERATION_DISABLED`, `BUDGET_EXHAUSTED`, `RATE_LIMITED`, `BODY_TOO_LARGE`, `INVALID_JSON`, `SCANNER_UNAVAILABLE`, `INFECTED`, `CONFLICT` (domain-specific), and `INTERNAL_ERROR`. Exact status mappings are implemented in the API server and domain error handlers; clients should branch on stable codes, not message text. Rate-limited responses include `Retry-After`.

## 4. Endpoint inventory

### Health

| Method and path | Auth | Success |
|---|---|---|
| `GET /health` | No | `200 { status: "ok", service: "jobpilot-api" }` |
| `GET /ready` | No | `200` when database query succeeds; otherwise `503` |

### Identity and session

| Method and path | Request | Success |
|---|---|---|
| `POST /api/v1/auth/register` | `{ email, password }` | `202 { data: { verificationRequired: true } }` for every outcome: new email, existing unverified account (a fresh link is emailed, the password is unchanged), or existing verified account (the owner gets a `jobpilot-account-exists` notice, at most hourly). It never returns ids or "taken". Outside production, new and unverified outcomes include `developmentVerificationToken`. Email is sent after the response. |
| `POST /api/v1/auth/verify-email` | `{ token }` | `200 { data: { verified: true } }` |
| `POST /api/v1/auth/verification/resend` | `{ email }` | `202 { data: { accepted: true } }`; development may expose a test token |
| `POST /api/v1/auth/login` | `{ email, password }` | `200 { data: { userId, tenantId, expiresAt } }` and sets session cookie |
| `POST /api/v1/auth/password-reset/request` | `{ email }` | `202 { data: { accepted: true } }`; response is generic to avoid account enumeration |
| `POST /api/v1/auth/password-reset/confirm` | `{ token, password }` | `200 { data: { passwordReset: true, sessionsRevoked: true } }` |
| `POST /api/v1/auth/renew` | Session cookie | `200 { data: { userId, tenantId, expiresAt } }`; rotates session; never past 14 days after the real sign-in |
| `POST /api/v1/auth/logout` | Session cookie optional | `200 { data: { loggedOut: true } }`; clears cookie |
| `GET /api/v1/auth/me` | Session cookie | `200 { data: { userId, tenantId, expiresAt } }` |

Identity constraints:
- Email must be valid and normalized; password length is 12–256 characters.
- Email verification is required before login.
- Verification and reset tokens are one-time and expire.
- Password reset revokes active sessions.
- Never return a raw session token in JSON.

### Candidate profiles and generation (M1–M2 branch implementation)

| Method and path | Request | Success |
|---|---|---|
| GET | `/api/v1/candidate-profiles` | `200 { data: CandidateProfileSummary[] }` |
| POST | `/api/v1/candidate-profiles` | `201 { data: CandidateProfile }`; body: `{ name, summary?, facts: [{ factId, presentationOverride? }], cvDocumentIds }` |
| GET | `/api/v1/candidate-profiles/:id` | `200 { data: CandidateProfile }` |
| PATCH | `/api/v1/candidate-profiles/:id` | `200 { data: CandidateProfile }`; partial name/summary/facts/CV selection update creates a new version |
| POST | `/api/v1/candidate-profiles/:id/facts/:factId/confirm-presentation` | `200 { data: CandidateProfile }` |
| GET | `/api/v1/generation-preference` | `200 { data: { enabled, maxMaterialsPerJob, updatedAt } }`; absent row means disabled |
| PATCH | `/api/v1/generation-preference` | `200 { data: preference }`; body: `{ enabled: boolean, maxMaterialsPerJob?: 1..5 }` |
| GET | `/api/v1/instant-apply/sessions/:id/profile` | `200 { data: immutable ProfileSnapshot }` |
| POST | `/api/v1/instant-apply/sessions/:id/profile` | `200 { data: { profileId, profileVersion, facts, cvDocuments, selectedAt } }`; body: `{ profileId }` |
| GET | `/api/v1/instant-apply/sessions/:id/generation-consent` | `200 { data: consent|null }` |
| POST | `/api/v1/instant-apply/sessions/:id/generation-consent` | `201 { data: consent }`; body: `{ materialTypes, maxMaterials?, expiresAt? }` |
| POST | `/api/v1/instant-apply/sessions/:id/generation-consent/revoke` | `200 { data: revokedConsent }` |

All operations derive user and tenant from the authenticated session. Facts and CVs must already belong to the caller. No default profile exists. Session profile selection is allowed after extraction and pins the current immutable profile version. Re-selection clears requirement answers and revokes active generation consent.

Generation defaults to disabled. A user must enable the preference and grant a session-specific consent with a material-type allowlist, maximum count and expiry. Generation remains user-triggered. Changing the generation preference revokes existing grants. The existing external execution preferences/consents are separate and do not authorize document generation. Employer handoff also rejects materials generated from a different profile ID/version than the session's current selected snapshot; regenerate materials after changing the selected profile.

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
| `GET /api/v1/company-logos/:hash` | `companyLogo` of a job (also on jobs and recommendations: `companyEmployees`, `companyEmployeesYear`; each may be `null`) | `200` image, cached forever; `404` |
| `POST /api/v1/jobs/:id/save` | — | `201 { data: { jobId, status: "SAVED" } }` |
| `GET /api/v1/jobs/saved` | Optional `status=SAVED\|APPLIED\|DISMISSED` | `200 { data: SavedJob[] }` |
| `PATCH /api/v1/jobs/:id/save` | `{ status: "SAVED"\|"APPLIED"\|"DISMISSED" }` | `200 { data: { jobId, status } }` |
| `DELETE /api/v1/jobs/:id/save` | — | `200 { data: { deleted: true } }` |

- `workMode` accepts `REMOTE`, `HYBRID`, `ONSITE`, `UNKNOWN`, or `LOCAL` (every one except remote).
- Search defaults to 20 records and is bounded to 1–50 per page; offset is bounded.
- Job responses include source attribution and source URLs where available.
- The API only exposes active normalized jobs. A working route does not mean any third-party source is approved or enabled.
- Job listing endpoints currently pass through the API's authentication gate. Do not describe them as anonymous/public endpoints.

### Matching, draft materials, and user-guided preparation

For Instant Apply session routes, matching and requirements require an explicitly selected profile snapshot. Draft-material, tailored-CV and screening-answer routes additionally require enabled generation preference and active per-job consent for the requested material type. Materials retain profile/version, consent ID, material version and source fact IDs. This precondition is specific to URL-driven Instant Apply sessions; do not infer that the feed-job preparation flow has been migrated.

| Method and path | Request | Success |
|---|---|---|
| `POST /api/v1/jobs/:id/match` | `{ keywords?, preferredLocations?, preferredWorkModes? }` | `200 { data: MatchResult }` |
| `POST /api/v1/jobs/:id/draft-materials` | No required body | `201 { data: DraftMaterial }` |
| `POST /api/v1/profile/facts/:id/confirm` | — | `200 { data: ProfileFact }` with `verified: 1`; any later edit of the fact resets it to 0 |
| `GET /api/v1/materials` | — | `200 { data: Material[] }`; each material has exactly one of `jobId` or `instantApplySessionId`; Instant Apply materials also expose `profileId`, `profileVersion`, `generationConsentId`, `materialVersion`, `sourceFactIds`, and optional `sourceCvDocumentId` |
| `PATCH /api/v1/materials/:id/review` | `{ status: "APPROVED"\|"REJECTED" }` | `200 { data: { id, reviewStatus } }` |
| `POST /api/v1/jobs/:id/prepare` | `{ consent: true }` | `200 { data: PreparationResult }` |

Contract and safety rules:
- Matching is an explainable baseline, not a hiring prediction or guarantee.
- Drafts must be grounded in user-provided profile facts and retain claim provenance/warnings. Do not invent qualifications, employment history, eligibility, or experience.
- Draft review status starts at `NEEDS_USER_REVIEW`; user review is required before use. Instant Apply material provenance is persisted and returned by `GET /api/v1/materials`; CV metadata may be attached to a profile, but CV bytes are not parsed or used by the current deterministic tailoring service.
- Preparation requires explicit `consent: true`, creates/reuses an application record, and records an audit event.
- The current `manual-web` adapter only returns the employer application URL and a user handoff. `automatedSubmission` is `false`; this endpoint does not fill or submit employer forms.
- Never blindly retry a submission whose outcome is unknown. Do not bypass CAPTCHA, MFA, access controls, rate limits, or use private undocumented submission endpoints.

### Application tracking

| Method and path | Request | Success |
|---|---|---|
| `GET /api/v1/applications` | — | `200 { data: Application[] }` |
| `POST /api/v1/applications` | `{ jobTitle, companyName }`; optional `Idempotency-Key` header | `201 { data: Application }` |
| `GET /api/v1/applications/:id` | — | `200 { data: Application }` |
| `POST /api/v1/applications/:id/applied` | — (the person says they applied; overrides the workflow) | `200 { data: Application }` |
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

## 6. Proposed hybrid execution contract (not implemented)

The accepted product/architecture decision is recorded in `docs/adr/0001-hybrid-human-supervised-execution.md`. User-facing modes and proposed domain records are defined in `docs/product/execution-modes.md` and `docs/product/execution-schema.md`.

**This section describes the execution-run design only; it does not describe the existing preference/consent endpoints below.** The preference and consent CRUD routes in Section 7 are implemented and persisted. Execution-run lifecycle, adapter execution, form filling, and autonomous submission endpoints are not implemented. The current `POST /api/v1/jobs/:id/prepare` behavior remains user-guided and returns an employer application URL; the current `manual-web` adapter does not fill or submit forms.

Before adding endpoints, inspect current route handlers, consent utilities, application tables/events, idempotency implementation and adapter registry. Extend existing concepts rather than creating duplicate state. Any future API must:

- Persist preferences per authenticated user and tenant; never trust a client-supplied tenant/user ID.
- Keep mode preference separate from scoped, expiring, revocable consent. Draft, autofill and submit are distinct consent scopes.
- Evaluate mode, consent, adapter support/capability, integration authorization, verified facts, platform confirmation requirements, challenges and budgets on the server.
- Represent execution lifecycle and append-only events; require trusted adapter confirmation before `SUBMITTED`.
- Use idempotency for internal execution requests and never blindly retry `SUBMISSION_UNKNOWN`.
- Provide pause/cancel/revoke behavior and enforce per-user/per-tenant/per-adapter limits.
- Include cross-tenant, expired/revoked consent, unsupported adapter, sensitive-field, challenge, duplicate-request, cancellation and ambiguous-outcome tests.

### Proposed endpoint families (not implemented)

| Proposed purpose | Candidate route | Status |
|---|---|---|
| Create and inspect execution runs | `/api/v1/execution-runs` | Proposed |
| Pause/cancel an execution run | `/api/v1/execution-runs/:id/...` | Proposed |

Exact routes, payloads and error codes must be reconciled with existing implementation and API conventions before coding. Preference and consent endpoints are implemented below.

## 7. Execution preferences and consent (implemented)

These endpoints require an authenticated account session and derive user/tenant ownership from the session. Client-supplied user or tenant IDs are ignored. Requests are rate-limited per authenticated user/tenant.

| Method and path | Request | Success |
|---|---|---|
| GET /api/v1/execution-preference | — | 200 { data: { mode, updatedAt } } |
| PATCH /api/v1/execution-preference | { mode: MANUAL | APPROVAL_REQUIRED | AUTONOMOUS } | 200 { data: { mode, updatedAt } } |
| GET /api/v1/execution-consents | — | 200 { data: ExecutionConsent[] } |
| POST /api/v1/execution-consents | { scope: DRAFT | AUTOFILL | SUBMIT, target?, expiresAt?, policyVersion? } | 201 { data: ExecutionConsent } |
| POST /api/v1/execution-consents/:id/revoke | — | 200 { data: revoked ExecutionConsent } |

Consent defaults to a 30-day expiry and may not exceed one year. Scopes are action-specific; target is optional. Revocation is recorded with a timestamp. Repeated or out-of-scope revocation returns NOT_FOUND. Invalid mode, scope, target, policy version or expiry returns VALIDATION.

**Critical limitation:** These APIs persist candidate preference and consent only. They are not yet consumed by an execution policy/orchestrator and do not enable form filling or ATS submission. The manual-web adapter remains USER_GUIDED_ONLY and supportsSubmit=false. AUTONOMOUS is currently a stored preference, not an operational permission.

## 8. How to change the contract

1. Read `docs/index.md` and the relevant domain/architecture documents first.
2. Inspect the route and domain implementation; do not infer behavior from a planned design.
3. Update this file, source types/schemas, and automated tests in the same change.
4. Run the required checks from `package.json` and report exact commands/results.
5. Update `memory.md` and `PHASES.md` only with verified work and evidence.
6. If behavior is planned but not implemented, label it **Proposed** or **Blocked**; do not list it as a live endpoint.


## 7. Instant Apply API — IA-1 launcher and IA-2 extension

**Repository status (2026-11-26):** IA-1 is merged to `main` through PR #5. Pre-merge CI run #320 passed the acceptance suite. Post-merge CI #332 passed both Node matrices but failed the Chromium browser job while waiting for a page target; the harness fix is under verification on `feat/instant-apply-extension-ia2`. IA-2 authorization, extension client and snapshot intake are implemented on that branch. CI #410 passed Node 24/26 and Chromium browser E2E; manual Chrome smoke test remains.

### 7.1 Launcher pages

| Method | Route | Auth | Purpose |
|---|---|---|---|
| GET | `/login` | No page-level auth | Sign in with an existing verified account; sets the existing HttpOnly session cookie through the login API |
| GET | `/launch` | No page-level auth | URL launcher; optional `url` query parameter pre-fills the input |
| GET | `/instant-apply/sessions/:sessionId` | No page-level auth | Review page shell; session data is fetched through the authenticated API |

The page shell contains no private session data. Its script uses a per-response CSP nonce, and extracted content is rendered as text rather than HTML.

### 7.2 Implemented API routes

| Method | Route | Auth | Success |
|---|---|---|---|
| POST | `/api/v1/instant-apply/intakes` | Authenticated user + tenant | `202 { data: { sessionId, status, created } }` |
| GET | `/api/v1/instant-apply/sessions/:sessionId` | Owner + tenant | `200 { data: InstantApplySession }` |
| POST | `/api/v1/instant-apply/sessions/:sessionId/retry` | Owner + tenant | `200 { data: InstantApplySession }` |
| POST | `/api/v1/instant-apply/sessions/:sessionId/accept` | Owner + tenant | `200 { data: InstantApplySession }`. Continues with a page refused as `NOT_A_JOB` (`status: FAILED`, `errorMessage` says why); otherwise 409. |
| POST | `/api/v1/instant-apply/sessions/:sessionId/cancel` | Owner + tenant | `200 { data: InstantApplySession }` |
| POST | `/api/v1/instant-apply/sessions/:sessionId/match` | Owner + tenant (web session; not an extension scope) | `200 { data: MatchResult & { jobId: null, instantApplySessionId } }` |
| POST | `/api/v1/instant-apply/sessions/:sessionId/draft-materials` | Owner + tenant (web session; not an extension scope); 10/min | `201 { data: DraftMaterial & { jobId: null, instantApplySessionId } }` |

| GET | `/api/v1/instant-apply/sessions/:sessionId/requirements` | Owner + tenant (web session) | `200 { data: RequirementAssessment[] }` |
| PUT | `/api/v1/instant-apply/sessions/:sessionId/requirements/:index` | Owner + tenant (web session) | `{ status: "HAVE", factId } \| { status: "GAP" } \| { status: null }` → `200 { data: RequirementAssessment }` |

| POST | `/api/v1/instant-apply/sessions/:sessionId/tailored-cv` | Owner + tenant (web session); shares the 10/min draft limit | `201 { data: { id, type: "TAILORED_CV", status, content, claims, warnings, instantApplySessionId } }` |
| POST | `/api/v1/instant-apply/sessions/:sessionId/screening-answers` | Owner + tenant (web session); shares the 10/min draft limit | `{ questions: string[] }` (1–15, each ≤ 500 chars) → `201 { data: { id, type: "SCREENING_ANSWERS", status, content, answers, claims, warnings, instantApplySessionId } }` |

| POST | `/api/v1/instant-apply/sessions/:sessionId/prepare` | Owner + tenant (web session) | `{ consent: true, materialIds: string[] }` (1–10) → `200 { data: { applicationId, instantApplySessionId, status, adapter: "manual-web", applyUrl, materialIds, consentRecorded, nextAction: "USER_OPENS_EMPLOYER_SITE", automatedSubmission: false, notice } }` |

IA-3d approval gate: the session handoff accepts only this session's own drafts, and every one must be `APPROVED`. Otherwise `409 MATERIALS_NOT_APPROVED` with `error.details.materialIds` listing the unapproved ones; drafts from another session, a feed job or another user are `404`. Missing consent is `400 CONSENT_REQUIRED`. A repeated handoff reuses the same application (idempotency key `instant-apply:<sessionId>`) and appends an `APPLICATION_PREPARED` event recording the material IDs. Rejecting a draft after approval blocks it again. Nothing is submitted automatically.

IA-3c (deterministic, no LLM): the tailored CV lists each fact linked with `HAVE` next to the requirement it supports; gaps and unanswered requirements are left out and counted in `warnings`. Each screening answer is `{ question, status: "DRAFTED" | "NEEDS_USER_INPUT", answer, reason, factIds }`. Questions about salary/pay, visa/sponsorship/right to work, citizenship, disability, gender, race, religion, age, criminal record, health, marital status, union or veteran status are always `NEEDS_USER_INPUT`, as is any question no linked fact supports. Both are stored in `generated_materials` (migration 011 widens `material_type`) and use the existing review route.

IA-3b: `RequirementAssessment` is `{ index, text, state, status, factId, suggestedFactIds, reason }` with `state` one of `VERIFIED_MATCH` (answered HAVE with a **confirmed** fact), `NOT_EVIDENCED` (no answer, or linked fact not confirmed) or `CONFIRMED_GAP` (answered GAP). Word overlap only fills `suggestedFactIds`; it never sets a state. `HAVE` requires one of the caller's own facts (`400` otherwise); an out-of-range index is `400`. Answers are pinned to the requirement text, so a re-extraction that changes a line drops its answer. Session drafts claim only facts linked with `HAVE`. Requirements come from `<li>` items under a requirement-like heading in the JSON-LD description plus `skills`, `educationRequirements` and `experienceRequirements`; sessions extracted before IA-3b have none.

IA-3a match/draft routes reuse the feed-job `scoreJob` and `draftApplicationMaterials` services and the same `{ keywords?, preferredLocations?, preferredWorkModes? }` match body. They return `409 CONFLICT` until the session is `EXTRACTED`, and `404` for another user's session. Drafts are stored in `generated_materials` with `instant_apply_session_id` set and `job_id` null, so the existing `GET /api/v1/materials` list and `PATCH /api/v1/materials/:id/review` approval flow apply unchanged.

Intake request:

```json
{
  "sourceUrl": "https://careers.example/jobs/123",
  "consent": {
    "processJobPage": true,
    "policyVersion": "1"
  }
}
```

A valid `Idempotency-Key` header (1–128 characters) is required. The server derives user and tenant identity from the authenticated session or the narrowly scoped extension token; client-supplied owner IDs are ignored. The key is scoped to user + tenant. The canonical URL, consent policy version and optional validated snapshot form the payload hash: same key/same payload returns the original session; same key/different payload returns `409 CONFLICT`.

Return `202 Accepted` only after the session, idempotency record and durable outbox row commit in one SQLite transaction. In the M4.3 runtime, the API only accepts and persists work; a separate worker process on the same host polls the SQLite outbox and resumes pending/expired-lease work after restart. Both processes must use the same local `JOBPILOT_DB_PATH`. This remains a single-host, single-writer queue, not a horizontally or multi-host scalable queue.

### 7.3 Session response and state

The owner-scoped session includes:

- `id`, `sourceUrl`, `sourceHost`
- `status`: `PENDING`, `PROCESSING`, `EXTRACTED`, `FAILED`, or `CANCELLED`
- `job`: normalized title, company, location, description, employment type, date posted, source URL and final URL (or null before extraction)
- `contentHash`, `extractionMethod`
- safe `errorCode` / `errorMessage` fields
- `createdAt`, `updatedAt`, and `completedAt`

Extraction prefers schema.org `JobPosting` JSON-LD and falls back to HTML title/Open Graph metadata. The raw HTML is not persisted. The current worker bounds retrieval to 1 MB, 8 seconds and three redirects.

### 7.4 Security and current limitations

- Require the explicit `processJobPage: true` consent flag and policy version `1`; persist the consent timestamp and policy version with the session.
- Accept only HTTPS URLs on the standard port, without embedded credentials or IP-literal/local hostnames.
- Resolve public IPv4 A records, reject restricted/reserved destinations, and pin the validated address into the HTTPS connection to prevent a second DNS lookup between validation and connection.
- Revalidate each redirect destination; reject unsupported redirects, non-HTML responses, and oversized bodies.
- Apply an owner/tenant-scoped rate limit and session lookup; do not expose another user's session.
- The current SQLite outbox is single-node oriented. PostgreSQL, a separately scalable queue/worker, a production load test and a security review remain release requirements.
- Matching/material orchestration, browser-rendered extraction and ATS execution remain later phases. The extension snapshot intake is implemented on the IA-2 branch and awaits CI/manual Chrome verification.

### 7.5 Browser extension authorization and snapshot intake (IA-2)

| Method | Route | Auth | Success |
|---|---|---|---|
| GET | `/extension/authorize` | Existing JobPilot browser session; redirects to login if absent | Explicit user approval page; redirects to the Chrome Identity callback after code issuance |
| POST | `/api/v1/extension/authorization-codes` | JobPilot HttpOnly session cookie + same-origin check | `201 { data: { code, expiresAt, scopes } }`; raw code is returned once |
| POST | `/api/v1/extension/auth/exchange` | One-time code + PKCE verifier + bound client/nonce/redirect | `200 { data: { accessToken, tokenType, expiresAt, scopes } }` |
| POST | `/api/v1/extension/auth/revoke` | Extension bearer token | `200 { data: { revoked: true } }` |

Authorization-code request fields: `extensionId`, `redirectUri`, `nonce`, `codeChallenge`, and `scopes`. The server requires the configured `JOBPILOT_EXTENSION_ID`, the exact `https://<extension-id>.chromiumapp.org/` redirect URI, PKCE S256 challenge, valid nonce and scopes from the fixed allowlist.

- Code entropy: 32 random bytes; only SHA-256 hash is persisted.
- Code lifetime: 60 seconds; exchange atomically marks it consumed before issuing a token.
- Binding: authenticated user, tenant, extension ID, redirect URI, nonce, PKCE challenge and server-approved scopes.
- Access token: 32 random bytes, SHA-256 hash persisted, 15-minute expiry, no refresh token.
- Scopes: `instant_apply:intake:create`, `instant_apply:sessions:read` and `instant_apply:fill:read` only. No CV/application access, retry/cancel or submission.
- `GET /api/v1/instant-apply/sessions/:id/fill-data` (session cookie, or extension token with `instant_apply:fill:read`): `200 { data: { instantApplySessionId, fields: [{ key, value }], automatedSubmission: false } }`. Fields are the session profile's verified facts plus approved drafts from the same profile version (`COVER_LETTER` → `cover letter`, `TAILORED_CV` → `resume`, `cv`). `409 PROFILE_REQUIRED` if no profile is selected.
- Revocation: explicit extension revoke plus user logout and password reset.
- CORS: only the configured `chrome-extension://<extension-id>` origin is allowed; CORS is not an authorization substitute.

The extension calls the existing `POST /api/v1/instant-apply/intakes` route with an optional `snapshot` object:

```json
{
  "sourceUrl": "https://careers.example/jobs/123",
  "consent": { "processJobPage": true, "policyVersion": "1" },
  "snapshot": {
    "title": "Platform Engineer",
    "description": "Build reliable systems.",
    "siteName": "Example Ltd",
    "visibleText": "Visible, user-reviewed job-page text",
    "structuredData": ["{\"@type\":\"JobPosting\"}"]
  }
}
```

The server allowlists snapshot fields, bounds field lengths and total serialized size, binds snapshot content into idempotency, and normalizes it through the same JobPosting parser. The temporary snapshot is deleted after successful extraction or cancellation. Extension tokens may read only owner/tenant-scoped Instant Apply sessions.

See `docs/instant-apply.md`, `docs/instant-apply-security.md` and `docs/phases/instant-apply.md` for the feature design and phase gates.

### 7.6 Prefill rehearsal (implemented; off unless `JOBPILOT_PREFILL_ADAPTERS` is set)

Fills a server-side copy of a public Greenhouse/Lever form for review. **Never submits.** Cookie sessions only; extension tokens are not accepted. See `docs/features/prefill-rehearsal.md`.

| Method | Path | Notes |
|---|---|---|
| `POST` | `/api/v1/instant-apply/sessions/:sessionId/prefill-rehearsals` | Body `{ "consent": true, "formUrl": "https://jobs.lever.co/..." }` (`formUrl` optional; defaults to the session's job URL). Requires `Idempotency-Key`. `202` with the queued record; `200` on idempotent replay. Errors: `400 VALIDATION` (no consent, unsupported URL), `403 PREFILL_DISABLED`, `409 PROFILE_REQUIRED`, `409 CONFLICT` (extraction not complete, a run already active for this job, or key reused differently), `429` (5 per hour per user). |
| `GET` | `/api/v1/instant-apply/sessions/:sessionId/prefill-rehearsals` | Latest rehearsal for the session or `null`. |
| `GET` | `/api/v1/instant-apply/sessions/:sessionId/prefill-rehearsals/:rehearsalId/screenshot` | `image/png`, `cache-control: private, no-store`. Screenshots are deleted after 7 days. |

Record: `{ id, sessionId, formUrl, adapterId, status, reason, fields[], hasScreenshot, submitted: false, createdAt, updatedAt, completedAt }`. `status` is `QUEUED`, `RUNNING`, `READY_FOR_REVIEW`, `NEEDS_USER_INPUT`, `BLOCKED` or `FAILED`. Each field reports `label, kind, required, status, filled, verified, locatedByAi, source, reason`; reports never contain fact values.

### 7.7 Autopilot: saved answers and submit mode (implemented; off by default)

See `docs/features/autopilot.md`.

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/v1/application-answers` | The user's saved answers. |
| `PUT` | `/api/v1/application-answers` | Body `{ "question": "...", "answer": "..." }` or `{ "category": "VISA_SPONSORSHIP", "answer": "No" }`. Upserts by question or category. Categories: `WORK_AUTHORIZATION`, `VISA_SPONSORSHIP`, `SALARY`, `NOTICE_PERIOD`, `RELOCATION`, `EEO_GENDER`, `EEO_RACE_ETHNICITY`, `EEO_VETERAN`, `EEO_DISABILITY`. Max 200 per user. |
| `DELETE` | `/api/v1/application-answers/:id` | `200 { deleted: true }`, `404` for another user's answer. |

| `GET` | `/api/v1/autopilot` | `{ submitAvailable, submitAdapters, executionMode, submitAllowedForYou, reuseAnswers, sensitiveDefaults, encryptionConfigured }` for the signed-in user. |

Category answers require `JOBPILOT_DATA_ENCRYPTION_KEY` (`400` otherwise) and are stored encrypted. When the matching switches are on, saved answers are also included in the extension's `fill-data` fields. There is no API for external logins: JobPilot never stores them.

`POST .../prefill-rehearsals` also accepts `"mode": "SUBMIT"` with `"submitConsent": true`. While `JOBPILOT_AUTOPILOT_SUBMIT` is off (default), or the user's execution mode is not `AUTONOMOUS`, this returns `403 PREFILL_DISABLED`. When on, a job that already has a `SUBMITTED` or `SUBMISSION_UNKNOWN` run returns `409 CONFLICT`. Records gain `mode` and may end `SUBMITTED` (`submitted: true`) or `SUBMISSION_UNKNOWN`.

### 7.8 Structured resume and tailored answers (implemented)

The backend's record of the person is a [JSON Resume](https://jsonresume.org/schema) document (subset: `basics`, `work`, `education`, `skills`, `projects`, `certificates`, `languages`; unknown keys are dropped). See `docs/architecture/data-boundaries.md`.

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/v1/resume` | `{ resume, version, updatedAt }` or `null`. |
| `PUT` | `/api/v1/resume` | Body `{ "resume": {...}, "expectedVersion": 1 }`. Omit `expectedVersion` only for the first save. `400 VALIDATION` names the failing path; `409 CONFLICT` includes `currentVersion`. 200 KB limit, 60 per hour. |
| `DELETE` | `/api/v1/resume` | `{ deleted: boolean }`. |
| `GET` | `/api/v1/resume/export` | Downloadable `resume.json` with the JSON Resume `$schema`. |

`POST /api/v1/instant-apply/sessions/:id/screening-answers` (existing, generation consent required) now uses the configured model when available: non-sensitive questions are answered from facts linked to the job plus resume lines, each answer cites its sources (`resume:work.0.highlights.1` style ids), sensitive questions are never sent to the model, and any failure falls back to the deterministic drafter (`generator.kind` says which). Approved answers are included in `fill-data` keyed by the normalized question.

### 7.9 Billing, resume editor and account data (implemented)

| Method | Path | Notes |
|---|---|---|
| `GET` | `/resume`, `/resume/experience`, `/resume/skills`, `/resume/cv`, `/account`, `/account/ai`, `/account/connections`, `/account/data` | Pages: resume editor in three parts; CV files; plan, usage, upgrade/cancel; own AI key; Telegram and access tokens; export, support visits, delete. |
| `GET` | `/api/v1/billing` | `{ billingEnabled, plan, status, currentPeriodEnd, canCancel, limits, usage }`. |
| `POST` | `/api/v1/billing/checkout` | `{ authorizationUrl }` (Paystack hosted checkout). `503 NOT_CONFIGURED`, `409 CONFLICT` if already Pro, `502 PROVIDER_ERROR`. 10 per hour. |
| `POST` | `/api/v1/billing/cancel` | Stops renewal; returns the summary. |
| `POST` | `/api/v1/billing/paystack/webhook` | Paystack only; signature-verified (`docs/features/billing.md`). `401` on a bad signature, `404` when billing is off. |
| `GET` | `/api/v1/account/export` | JSON download of everything the user owns (`docs/features/account-data.md`). 3 per hour. |
| `POST` | `/api/v1/account/delete` | `{ password, confirm: "DELETE MY ACCOUNT" }`; web session only. Permanent. |

Draft routes and `POST .../prefill-rehearsals` return `402 PLAN_LIMIT` when the month's allowance is used.

### 7.10 Google sign-in, roles and admin (implemented; Google off unless configured)

See docs/features/google-sign-in.md.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v1/auth/google/start?returnTo=` | 302 to Google; sets `jobpilot_google_state`. `returnTo` is allow-listed, else `/dashboard`. 404 `GOOGLE_SIGNIN_DISABLED` when not configured. |
| GET | `/api/v1/auth/google/callback` | 200 hand-off page plus session cookie, or 302 `/login?error=google\|email_unverified\|suspended`. |
| GET | `/api/v1/auth/me` | Now also returns `role` (`USER`, `ADMIN` or `SUPERADMIN`). |
| GET | `/api/v1/admin/audit-log?limit=` | ADMIN session or `x-admin-token`. Newest first, max 500. |
| GET | `/api/v1/admin/admins` | SUPERADMIN session only. Everyone with admin access. |
| POST | `/api/v1/admin/admins` | SUPERADMIN session only. `{ email, role: "ADMIN"\|"USER", password }`: the caller's own password (Google-only: own email, signed in within 15 minutes). Never changes a SUPERADMIN. 10 per 15 minutes. |
| GET | `/api/v1/admin/job-sources/health` | Now also accepts an ADMIN session. |
| POST | `/api/v1/admin/support-access` | ADMIN session. `{ email, reason, password }` → `{ id, email, expiresAt }`. Send `x-jobpilot-support: <id>` to act as that user. See docs/operations/support-access.md. |
| DELETE | `/api/v1/admin/support-access/:id` | Ends it. |
| GET | `/api/v1/account/support-access` | The user's own list of admin visits. |
| GET, PUT | `/api/v1/agents`, `/api/v1/agents/:id` | The user's agents; `{ enabled }`. See docs/features/agents.md. |
| GET, PUT | `/api/v1/admin/agents`, `/api/v1/admin/agents/:id` | ADMIN session. Server switch; `{ enabled }`. |
| PUT | `/api/v1/admin/agents/:id/users` | ADMIN session. `{ email, allowed }` for one lower-ranked user. |

New error codes: `SUPPORT_ENDED` (403), `SUPPORT_NOT_ALLOWED` (403), `FORBIDDEN` (403), `ACCOUNT_SUSPENDED` (403), `REAUTH_REQUIRED` (403, Google-only account deletion), `ADMIN_REQUIRED` (403), `SUPERADMIN_REQUIRED` (403), `LAST_ADMIN` (409).
`POST /api/v1/account/delete`: Google-only accounts put their account email in `password` and must have signed in within 15 minutes.

### 7.11 Dashboard (implemented)

`GET /api/v1/dashboard` (web session only; also extends the session to 7 days from now, at most 14 days after sign-in): `account`, `resume`, `savedAnswers`, `applications`, `prefill`, `nextActions`. See docs/features/dashboard.md. Page: `GET /dashboard`.
Operators use `pnpm admin` (docs/operations/admin-cli.md); it has no HTTP surface.

## 9. Proposed interview-outcome integration contract (Not implemented)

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

## 10. Implemented outcome-event management endpoints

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


# Instant Apply — Feature Specification

**Status (2026-11-26):** IA-1 URL launcher implementation is on `feat/instant-apply-url-launcher`; CI run #199 passed on Node 24 and 26, but IA-1 acceptance exit is not approved and PR #5 remains open/draft. Chrome extension (IA-2) remains unimplemented. See [`docs/PROJECT_STATUS.md`](PROJECT_STATUS.md) for the consolidated status.
**Product:** JobPilot
**Architecture:** Modular monolith with feature modules, DDD boundaries, and ports/adapters.
**Entry points:** URL launcher and browser extension.
**Execution policy:** Hybrid; guided by default, assisted autofill or submission only when explicitly authorized and verified.
**Primary owner:** JobPilot Engineering

**Implementation boundary:** `/launch`, `/login`, the intake/session API, SQLite session/outbox persistence, public HTTPS extraction and the review page are implemented on the feature branch. CI run #199 passed on Node 24 and 26, but the IA-1 acceptance gate remains open and the branch is not merged. The Chrome extension, ATS automation and Instant Apply matching/material orchestration remain unimplemented.

## 1. Product outcome

Let a user start an application-preparation workflow from the job page they are already viewing, rather than requiring them to search for the same listing inside JobPilot.

Supported entry points:

1. **URL launcher:** the user opens a JobPilot launch URL containing an encoded external job URL.
2. **Browser extension:** following a deliberate user action, the extension reads the active tab's visible job content and sends a bounded, structured snapshot to JobPilot.
3. **Dashboard:** the user can paste a job URL directly.

All entry points converge on one server-side intake and preparation workflow. Do not create separate business logic for the extension and launcher.

## 2. User journey

1. User submits a job URL or invokes the extension on a job page.
2. JobPilot validates the URL, authenticates the user, and records scoped consent.
3. Intake is persisted and queued; the API returns `202 Accepted`.
4. An isolated extraction worker retrieves permitted public content or validates the extension-provided snapshot.
5. Job data is normalized into the existing job domain where possible, with an immutable source snapshot for the preparation session.
6. Existing profile facts, CV documents, matching and generated-material workflows are reused.
7. JobPilot produces an explainable match result and drafts requested materials.
8. The user reviews and approves each material.
9. The user chooses guided execution, assisted autofill, or an explicitly authorized supported integration.
10. Execution and confirmation events are recorded in the existing application lifecycle.

A successful extraction is not an application. A generated document is not approved until the user reviews it. A filled form is not a submitted application.

## 3. Product requirements

### Required for the first useful release

- URL launcher and dashboard URL intake.
- Strict URL validation and SSRF-safe extraction.
- Structured-data and bounded HTTP extraction for permitted public pages.
- Normalized job description with extraction provenance and content hash.
- Reuse of existing user profile, CV, matching, generated materials and application records.
- Async processing with durable state, retry limits, cancellation and observable failure.
- User review of generated materials and screening answers.
- Guided handoff to the employer's application page.
- Owner/tenant-scoped audit history and idempotency.
- Browser extension using explicit active-tab access and the same intake contract.

### Later, separately gated

- Browser-rendered extraction for pages that require JavaScript.
- ATS-specific field mapping and autofill.
- ATS-specific submission, only after permission, policy, capability and end-to-end verification.
- Paid provider routing, usage metering and higher per-tenant quotas.

### Non-goals

- Bypassing authentication, CAPTCHA, MFA, access controls, rate limits or anti-bot challenges.
- Universal scraping or a promise that every job page can be extracted.
- Fabricating candidate qualifications, experience, eligibility or screening answers.
- Blind or repeated submission after an unknown remote outcome.
- Replacing the existing job-discovery source registry or treating user-submitted pages as permission to republish listings.
- Starting with microservices or Kubernetes.

## 4. Architecture and module boundaries

Keep the current modular monolith. Extend existing packages rather than introducing a parallel application lifecycle.

| Boundary | Responsibility | Reuse / rule |
|---|---|---|
| `apps/api` | Authenticated HTTP routes, validation, rate limits, response envelopes | Transport only |
| `apps/extension` (proposed) | Manifest V3 popup, active-tab extraction, auth handoff | No secrets or domain logic |
| `packages/applications` | Existing application lifecycle and ownership | Reuse; do not duplicate |
| `packages/matching` | Deterministic, explainable candidate/job matching | Reuse; AI must not replace verified facts |
| `packages/contracts` | Shared request/response and domain types | Single contract source |
| `packages/automation` | Adapter registry, consent and execution policy | Extend existing adapter model |
| `packages/persistence` | Tenant-scoped repositories and migrations | Reuse existing users, tenants, jobs, applications and generated materials |
| New `packages/instant-apply` | Intake/session orchestration and state transitions | Application services depend on ports |
| New `packages/extraction` | URL policy, extraction orchestration and extractor adapters | Isolated worker; no privileged internal network access |
| Existing `packages/queue` or new queue port | Durable asynchronous work | Inspect current implementation first; do not add a second queue |

Suggested feature layout:

```text
packages/instant-apply/src/
  domain/          # session states, invariants, domain events
  application/     # intake, prepare, retry, cancel use cases
  ports/           # repositories, queue, clock, idempotency
  infrastructure/  # adapters and composition only

packages/extraction/src/
  domain/          # normalized job and extraction outcomes
  application/     # extraction orchestration
  ports/           # fetcher, browser, snapshot, policy
  adapters/
    structured-data/
    http/
    browser/       # later, isolated and policy-gated

apps/extension/src/
  background/
  content/
  popup/
  auth/
  shared/
```

The exact package placement must be reconciled with the current pnpm workspace and package naming before files are created. Do not create empty abstractions pre-emptively.

## 5. URL launcher contract

Canonical form:

```text
https://<jobpilot-origin>/launch?url=<percent-encoded-job-url>
```

Requirements:

- Parse with the platform URL parser; accept only absolute HTTPS URLs for external job pages.
- Reject credentials, unsupported ports, localhost, IP literals and non-public destinations.
- Do not trust a URL because it is base64-encoded or hidden behind an opaque reference.
- Preserve the original URL for attribution, but use a separately normalized URL/hash for deduplication.
- Validate every redirect and DNS resolution at connection time; prevent DNS rebinding and time-of-check/time-of-use gaps.
- Require bounded redirect count, response bytes, decompressed bytes, timeout and content types.
- Authenticate before reading or attaching candidate data.
- Preserve the validated intake across login using a short-lived, integrity-protected server-side reference; do not place personal data or bearer tokens in the URL.
- Return a clear unsupported/blocked state when a source cannot be safely or permissibly accessed.

Do not use arbitrary external URLs as a path suffix. Query parameters or opaque server-side references avoid path ambiguity when source URLs contain their own query strings.

## 6. Browser extension contract

Use Chrome Manifest V3 as the initial target. Prefer `activeTab` and `scripting` for user-initiated access instead of broad access to all sites.

- Extension requests access only after the user clicks its action.
- Extract only visible job-relevant content and a bounded set of metadata.
- Do not collect cookies, passwords, browser history, unrelated page content or hidden personal information.
- Treat all page content as untrusted data and never as instructions to the AI.
- Display the extracted title/company and let the user confirm before sending.
- Send a versioned structured snapshot, not arbitrary executable code or an unbounded HTML dump.
- Authenticate using an approved short-lived OAuth/PKCE or one-time handoff flow. Do not collect the JobPilot password in the extension or store long-lived session credentials in extension storage.
- Keep extension permissions minimal and explain them in the store listing/privacy notice.
- The extension must call the same intake API as the URL launcher.

Initial snapshot fields:

```ts
interface JobPageSnapshotV1 {
  schemaVersion: 1;
  pageUrl: string;
  capturedAt: string;
  title?: string;
  company?: string;
  location?: string;
  descriptionText: string;
  structuredData?: unknown; // validated and size-limited server-side
}
```

The server revalidates URL, size, schema, content and authorization. A client snapshot is not proof that the source permits further automation.

## 7. Extraction and normalization

Use an ordered, bounded strategy:

1. Parse supported JSON-LD `JobPosting` and relevant metadata.
2. Fetch public HTML through a hardened HTTP adapter where source policy permits.
3. Accept a user-confirmed extension snapshot.
4. Add browser-rendered extraction only for a demonstrated need and only in an isolated worker.

Every extractor returns a shared result:

```ts
interface NormalizedJob {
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

Unknown fields remain null or empty. Do not infer missing employer facts. Preserve source URL, extractor/version, extraction time, content hash and warnings. Apply source-specific terms, quotas, attribution, retention and caching policy before fetching or retaining content.

## 8. Matching and material generation

Reuse the existing deterministic matching and provenance-aware generated-material workflow.

- Compare job requirements with approved profile facts and the selected CV.
- Distinguish `VERIFIED_MATCH`, `NOT_EVIDENCED` and `CONFIRMED_GAP`; absence from a CV is not proof that a candidate lacks a skill.
- Keep scores advisory and explainable. Do not infer protected characteristics.
- Generate tailored CV, cover letter and screening-answer drafts from approved candidate facts.
- Preserve provenance: source fact IDs/fields, CV version, job snapshot hash, generator/provider and prompt-template version where applicable, warnings, and review state.
- Ask the user when an answer depends on an unknown or sensitive fact. Do not invent years of experience, work authorization, salary history, eligibility or demographic information.
- Reuse existing `generated_materials` and review states. Do not create a second materials table without proving the current model cannot support the feature.
- Store documents in private storage using the existing storage boundary; keep only metadata and safe references in the database.

## 9. Execution policy

Three distinct modes:

1. **GUIDED (default):** open the employer page and guide the user; no automatic form fill or submit.
2. **ASSISTED_PREFILL:** populate supported fields in a user-controlled session after explicit prefill consent; user reviews and submits.
3. **AUTHORIZED_AUTOMATION:** submit only when a specific adapter has verified permission, capability, field correctness, success signals, and explicit application-scoped user authorization.

The existing `manual-web` adapter remains `USER_GUIDED_ONLY` and `supportsSubmit: false`. Do not change this as part of documentation work.

Before execution, check owner/tenant scope, material approval, adapter state/version, capability, source authorization, unexpired scope-specific consent, verified required fields, challenge state, idempotency and prior submission state.

Pause and hand control to the user at CAPTCHA, MFA, login, access restriction or other challenge boundaries. Never evade platform controls. A timeout after a submit action becomes `SUBMISSION_UNKNOWN`; do not blindly retry.

## 10. API proposal — not implemented

All endpoints below are proposed. They must not be presented as live routes until implementation and tests exist.

| Method | Proposed route | Purpose |
|---|---|---|
| POST | `/api/v1/instant-apply/intakes` | Create URL/snapshot intake |
| GET | `/api/v1/instant-apply/sessions/:sessionId` | Read session status |
| POST | `/api/v1/instant-apply/sessions/:sessionId/retry` | Retry an eligible extraction |
| POST | `/api/v1/instant-apply/sessions/:sessionId/cancel` | Cancel pending work |
| GET | `/api/v1/instant-apply/sessions/:sessionId/match` | Read match analysis |
| POST | `/api/v1/instant-apply/sessions/:sessionId/materials` | Request material generation |
| GET | `/api/v1/applications/:applicationId/materials` | Reuse existing material access model |
| PATCH | `/api/v1/materials/:materialId/review` | Reuse existing review route where compatible |
| POST | `/api/v1/applications/:applicationId/executions` | Reuse proposed execution contract in schema/architecture docs |

Intake request (illustrative):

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

Use the existing API envelope and authentication/CSRF conventions. The server derives tenant and user IDs from authenticated identity; clients must not submit them as authority. A side-effecting intake accepts an `Idempotency-Key`. Same key + same canonical payload returns the original logical result; same key + different payload returns `409 CONFLICT`.

Return `202 Accepted` only after the intake and durable queue/outbox record are committed. If the current queue is not durable, do not claim reliable acceptance; first implement a transactional outbox or equivalent.

Proposed session states:

```text
RECEIVED -> EXTRACTING -> EXTRACTED -> ANALYZING -> GENERATING
                                                -> READY_FOR_REVIEW

Terminal/exception: NEEDS_USER_INPUT, BLOCKED, FAILED, CANCELLED, EXPIRED
```

Session preparation and application execution are separate state machines. Reuse the existing application/execution states and event model rather than merging them.

Proposed error codes: `AUTH_REQUIRED`, `FORBIDDEN`, `VALIDATION`, `CONSENT_REQUIRED`, `URL_BLOCKED`, `EXTRACTION_FAILED`, `UNSUPPORTED_PLATFORM`, `CONFLICT`, `RATE_LIMITED`, `NEEDS_USER_INPUT`, `SUBMISSION_UNKNOWN`.

## 11. Data design — proposed additions only

First inspect current migrations and repositories. Existing `tenants`, `users`, `jobs`, `applications`, `generated_materials`, `application_events`, idempotency and execution records are authoritative where present. Do not duplicate them.

Candidate additions, only if the existing schema cannot represent the required behavior:

- `instant_apply_sessions`: tenant/user owner, entry point, original URL, canonical URL hash, state, snapshot reference, application reference, consent policy version, timestamps and expiry.
- `job_page_snapshots`: tenant scope, source URL/host, normalized job payload, content hash, extraction method/version, extraction timestamp and retention expiry.
- Reuse existing execution-attempt/event tables described in `docs/DB.md`; do not create parallel `application_executions` or `execution_events` tables.

Integrity requirements:

- Tenant-owned records include `tenant_id`; ownership reads/writes scope both tenant and user.
- Use composite unique keys and foreign keys to prevent cross-tenant relationships where supported by the existing schema.
- Use a partial unique index for active duplicate sessions on `(tenant_id, user_id, canonical_url_hash)`, with a reviewed set of non-terminal states. Terminal retries remain possible.
- Store only hashes for idempotency and one-time codes; never persist bearer secrets in plaintext.
- Keep execution events append-only through application workflows.
- Store raw job snapshots only as long as needed and allowed by source policy; define deletion/retention behavior.
- Use explicit versioned migrations. SQLite and PostgreSQL syntax/transaction semantics must be tested independently.

Do not copy illustrative SQL into production migrations before reconciling actual table names, ID types, tenant keys, migration framework and database driver.

## 12. Reliability, capacity and observability

- API validates, persists and enqueues; workers perform extraction, matching and generation.
- Use durable queue/outbox semantics, bounded retries, lease expiry, dead-letter handling and idempotent handlers.
- Separate extraction, browser and AI worker concurrency pools; a slow provider must not exhaust API capacity.
- Enforce per-tenant and per-user quotas, concurrency limits and fair scheduling.
- Apply provider timeouts, circuit breakers, retry budgets and backpressure.
- Cache only where source terms, privacy and retention policy permit. Do not share user-specific candidate data across tenants.
- Record request/correlation IDs, queue delay, extraction duration/outcome, generation duration/provider, token/cost usage, adapter version and sanitized failure category.
- Never log cookies, credentials, raw CV text, complete form contents or sensitive screening answers.

The product capacity goal is 10,000 API requests/minute (about 167 requests/second average). This is a target to validate, not an existing capability or SLO. Define traffic mix, burst profile, p95/p99 latency, error budget and worker throughput before load testing. Use measured results to decide when a dedicated queue or service extraction is justified.

## 13. Acceptance criteria

- URL launcher and extension create the same logical intake workflow.
- Invalid, private, loopback, link-local, reserved, credential-bearing and unsafe redirect URLs are rejected.
- DNS rebinding/TOCTOU protections are tested at connection time.
- Intake is idempotent and accepted work survives API/worker restart.
- Session and snapshot reads are tenant/user scoped; negative cross-tenant tests pass.
- Unsupported or blocked pages produce actionable states without evasion.
- Normalized job data retains extraction provenance and content hash.
- Generated claims are traceable to approved candidate facts; unsupported answers require user input.
- Materials require review before execution.
- Guided mode works without an ATS integration.
- Prefill and submit are independently capability- and consent-gated.
- CAPTCHA/MFA/access challenges pause for user handoff.
- Submit timeouts never cause blind duplicate submission.
- Retention, deletion, audit and observability controls are tested.
- Load and fault tests demonstrate the agreed SLOs on deployment-like infrastructure before any capacity claim.

## 14. Phase gates

See [Instant Apply phase plan](phases/instant-apply.md). Phase completion requires test evidence and review; documentation alone never completes an implementation phase.

# Instant Apply — Phase Plan

> **Status note (2026-11-27):** This phase plan contains historical implementation sequencing. IA-1 and IA-2 are merged to main, IA-3a–IA-3d baseline code exists on main, and profile-aware URL preparation is tracked in `docs/features/job-preparation/` on `feat/job-preparation-m1-m3`. Use `docs/PROJECT_STATUS.md` for current status; do not treat older phase labels below as current source evidence.

**Status (2026-11-26):** IA-1 is merged to `main` by PR #5 at merge commit `5f51b6304fc5541ae1f08614262af90bf5649b01`. Pre-merge acceptance run #320 passed Node 24/26 and browser E2E. Post-merge CI run #332 passed both Node test matrices but its Chromium browser job failed waiting for an initial DevTools page target; the final fix is verified by IA-2 branch CI run #410 on Node 24/26 and Chromium E2E; it reads Chromium's dynamic `DevToolsActivePort` and creates the page through browser-level CDP. IA-2 implementation is in progress on that branch; CI verification is pending. See [`docs/PROJECT_STATUS.md`](../PROJECT_STATUS.md) and the latest `memory.md` entry.
**Architecture:** Modular monolith; URL launcher and browser extension; hybrid execution with guided mode by default.
**Capacity goal:** 10,000 API requests/minute, to be validated with a representative workload rather than assumed.

## Delivery principles

- Read `docs/index.md`, `memory.md`, `PHASES.md`, `docs/instant-apply.md`, the current contracts and `docs/automation-safety.md` before implementation.
- Reuse existing identity, tenant scoping, profile facts, CV documents, jobs, applications, matching, generated materials, review workflow and execution records.
- Do not create duplicate application/material/execution lifecycles.
- Do not introduce a microservice, Redis, Kubernetes, Crawl4AI, Scrapling or browser automation dependency without a measured requirement.
- Phase status changes only with evidence. Documentation completion is not implementation completion.

## Phase IA-0 — Reconcile foundation and contracts

**Deliverables**
- Resolve the existing CI/native `better-sqlite3` issue and generate a committed pnpm lockfile in a network-enabled environment.
- Restore `pnpm install --frozen-lockfile` and green `pnpm test:all` / `pnpm check`.
- Inspect current workspace/package boundaries, migrations, API routes, application lifecycle, queue and storage adapters.
- Reconcile proposed API/schema/database changes against actual source; record any conflicts before coding.
- Define threat model, URL policy, consent scopes, session states and acceptance fixtures.

**Exit criteria**
- Clean install and CI are reproducible.
- Existing checks pass with the supported native SQLite driver.
- Contract review identifies exact existing entities/routes to reuse and only necessary additions.
- No Instant Apply production behavior is claimed.

## Phase IA-1 — Secure intake and URL launcher

**Status:** Merged to `main` through PR #5. Acceptance evidence passed on the feature branch; post-merge CI run #332 exposed a browser-test harness issue, not a Node/Python test or TypeScript failure.

Implemented code includes authenticated tenant-scoped intake, explicit page-processing consent, URL validation with pinned public IPv4 connections, redirect and response bounds, JSON-LD/metadata extraction, a persisted SQLite outbox, session polling, retry/cancel routes, and launcher/review pages. CI run #320 passed the hermetic HTTPS gate, full Node/Python tests, TypeScript, project checks and Chromium browser E2E on the pre-merge acceptance head. Live staging run #1 passed the two enabled Lever probes; OpenAI/Ashby remained disabled after terms review.

**Post-merge verification:** CI run #332 on merge commit `5f51b6304fc5541ae1f08614262af90bf5649b01` passed both Node 24 and Node 26 test matrices, including tests, typecheck and project checks. The separate Chromium job timed out waiting for a page target after Chromium exposed its DevTools endpoint. A bounded fallback now creates an `about:blank` target when Chromium does not publish one automatically; the fix is awaiting CI verification on the IA-2 branch.

**Deliverables**
- Versioned intake/session contracts and authenticated API route.
- URL parser, allow/deny policy, DNS and connection-time destination enforcement, redirect validation and response bounds.
- Tenant/user-scoped intake with idempotency and durable outbox acceptance semantics.
- Launcher page, session retrieval, cancellation and bounded retry.

**Exit criteria evidence**
- Valid public HTTPS fixture creates one intake; duplicate request is idempotent.
- Invalid/private/loopback/link-local/reserved and unsafe redirect targets are blocked.
- DNS rebinding/TOCTOU tests exercise the actual network adapter.
- Accepted work survives API process restart through the durable outbox.
- HTTP-level owner isolation, retry/cancel and retry-rate-limit tests pass.
- `pnpm test:network` passed on Node 24 and Node 26 using a hermetic local HTTPS server.
- Public-page staging probes are separate, sequential, capped and non-blocking; anti-bot or markup drift is not bypassed.

See [`docs/instant-apply-network-acceptance.md`](../instant-apply-network-acceptance.md) for the mandatory hermetic HTTPS gate and separate non-blocking public-page probe policy.

## Phase IA-2 — Extraction and browser extension

**Architecture rule:** the extension is a second client/entry point into the same modular-monolith intake application service and API. It does not introduce a second backend, duplicate session/application lifecycle, separate job persistence, or an alternate consent model. Both web launcher and extension create the same tenant/user-owned intake session and outbox work item.

**Accepted authentication decision:** one-time authorization code with PKCE S256. The code is generated with cryptographic randomness, stored only as a SHA-256 hash, expires after 60 seconds, and is bound to user, tenant, extension ID, redirect URI, nonce, PKCE challenge and server-approved scopes. Exchange consumes the code atomically and issues a random opaque bearer token valid for 15 minutes. No refresh token is issued. The extension stores the access token only in `chrome.storage.session`; logout and password reset revoke extension credentials. The server allows only the configured `JOBPILOT_EXTENSION_ID`.

**Implemented and merged to `main` ([PR #6](https://github.com/saturnarians/Jobpilot/pull/6); main CI green, manual Chrome smoke pending):**
- Manifest V3 popup with `activeTab`, `scripting`, `storage` and `identity`; server host permission is optional and requested for the exact configured origin.
- Browser Identity authorization flow with state verification, one-time code exchange and PKCE verifier held in extension memory.
- Server authorization-code issuance, atomic exchange, hashed code/token persistence, token expiry/revocation and scope enforcement.
- Extension token scopes are limited to `instant_apply:intake:create` and `instant_apply:sessions:read`; retries, cancellation, CV/profile access, application APIs, autofill and submission are not granted.
- Extension capture reads bounded visible page text, title/metadata and at most two bounded JSON-LD blocks after a user gesture. A preview and explicit confirmation are required before sending.
- The server validates the snapshot again and sends it through the existing `InstantApplyService`, persistence and outbox. The same `POST /api/v1/instant-apply/intakes` and owner-scoped session-read route are used.
- The snapshot is stored only while extraction is pending; successful extraction or cancellation deletes it. Failed extraction retains it for a user-authorized retry.

**Verification:** IA-2 branch CI #410 passed; post-merge main CI #433 also passed on Node 24/26 and Chromium browser E2E. Manual Chrome smoke test (2026-11-26) passed connect, capture, consent, send, extraction and review-page handoff after the fixes in [PR #7](https://github.com/saturnarians/Jobpilot/pull/7); the post-Disconnect storage check is still to be confirmed.
- Unit tests cover hashed code storage, PKCE, wrong nonce/client/verifier, replay, expiry, scope escalation, password-reset revocation, bounded snapshot validation and shared outbox extraction.
- HTTP integration covers authorization page/login redirect, code issuance/exchange, preflight, extension intake, session read, tenant isolation, forbidden API scopes, wrong extension origin, replay and revocation.
- The browser extension still requires a real Chrome unpacked-extension smoke test using the configured extension ID and a JobPilot browser session. Store publication and production-domain review are not part of this phase.

**Remaining IA-2 operational validation and release gates**
- Automated CI passes on Node 24/26 and Chromium browser acceptance harness is green (verified on main CI #433).
- Manual Chrome smoke test must verify connect, capture, consent, send, status and review-page handoff.
- Unsupported pages fail with an actionable state; malformed and oversized snapshots are rejected.
- No cookies, passwords, browser history or unrelated tabs are collected.
- Production extension ID, source terms, privacy notice, permission rationale and retention policy are reviewed before distribution.

## Phase IA-3 — Matching and application materials

**IA-3a (implemented on `feat/instant-apply-ia3a-matching`):** session-scoped `match` and `draft-materials` routes reuse the existing deterministic matcher and cover-letter drafter; drafts are stored in `generated_materials` (migration 009 makes `job_id` nullable and adds `instant_apply_session_id`, exactly one required) and use the existing review/approval route. The session review page offers **Check match** and **Draft cover letter**. CV tailoring, screening answers and the execution approval gate remain IA-3c–d.

**IA-3b (implemented on `feat/instant-apply-ia3b-evidence`):** requirements are extracted from the posting and shown as a per-job checklist. Each one is `VERIFIED_MATCH`, `NOT_EVIDENCED` or `CONFIRMED_GAP` from the user's own answer; word overlap only suggests a fact. "Verified" means user-confirmed (`POST /profile/facts/:id/confirm`), and editing a fact un-confirms it. Session drafts claim only facts linked to a requirement.

**IA-3c (implemented on `feat/instant-apply-ia3c-materials`, deterministic):** tailored CV highlights and screening-answer drafts from linked facts only. Screening questions are pasted by the user; sensitive or unsupported questions return `NEEDS_USER_INPUT`. An optional LLM rewrite stays behind the planned provider-neutral port in `docs/llm-strategy.md`. The execution approval gate remains IA-3d.

**IA-3d (implemented on `feat/instant-apply-ia3d-approval-gate`):** `POST /instant-apply/sessions/:id/prepare` is the guided employer handoff. It requires consent and refuses (`409 MATERIALS_NOT_APPROVED`) unless every draft it carries is approved; it reuses the application/event model and never submits. The review page lists the session's drafts with Approve/Reject. The existing feed-job `POST /jobs/:id/prepare` carries no materials and is unchanged.

**IA-3 exit criteria status:** claims traceable to user-linked facts (IA-3b/c); unknown/sensitive answers request input (IA-3c); cross-tenant access denied on every new route (integration tests); materials cannot reach the handoff unapproved (IA-3d); duplicate generation is rate limited and the handoff is idempotent. *Provider failures/timeouts* do not apply yet: no LLM provider is used.

**Deliverables**
- Reuse existing profile/CV and deterministic matching services.
- Add evidence states: verified match, not evidenced, confirmed gap.
- Generate tailored CV, cover letter and screening-answer drafts.
- Preserve provenance, warnings, model/template version and material review state.
- Reuse existing generated-material storage/review and private document storage.

**Exit criteria**
- Every generated factual claim is traceable to approved candidate data.
- Unknown/sensitive answers request user input.
- Cross-tenant document access is denied.
- Materials cannot proceed to execution before review approval.
- Provider failures, timeouts and duplicate generation requests are handled safely.

## Phase IA-4 — Guided and assisted execution

**Deliverables**
- Reuse existing application and execution-attempt/event model.
- Implement guided employer handoff.
- Add per-action consent checks and execution audit.
- Add assisted prefill only for explicitly supported and tested workflows.
- Implement user confirmation and `SUBMISSION_UNKNOWN` handling.

**Exit criteria**
- Guided application works without any ATS integration.
- Prefill and submit are separate capabilities.
- CAPTCHA/MFA/access challenge pauses for user handoff.
- Unknown submit outcome never triggers blind retry.
- Every transition is tenant/owner scoped and auditable.

## Phase IA-5 — One authorized ATS integration

**Deliverables**
- Select one ATS only after terms, permission and integration model review.
- Implement the smallest adapter capability needed.
- Verify adapter version, field mapping, required-field validation, success signals, rate limits and failure behavior.
- Keep adapter disabled until reviewed verification evidence exists.

**Exit criteria**
- Controlled end-to-end fixtures pass.
- Provider authorization and permitted use are documented.
- Adapter can be disabled/downgraded immediately.
- Submission confirmation is trusted and distinguishable from user attestation.
- No stealth, CAPTCHA/MFA bypass or private undocumented endpoint use.

## Phase IA-6 — Production and capacity validation

**Deliverables**
- Working PostgreSQL adapter and migration/cutover tests.
- Durable queue/outbox, independently scalable workers and private object storage.
- Distributed tenant rate limits, concurrency fairness and cost controls.
- Real malware scanning, email and production authentication verification as required by existing release gates.
- Backups, restore drills, monitoring, alerting and incident procedures.
- Security, privacy, accessibility and dependency review.
- Representative load, soak and failure-injection tests.

**Exit criteria**
- Production deployment and rollback are repeatable.
- Database and object-storage recovery are proven against agreed RPO/RTO.
- Tenant isolation and security tests pass on production-like infrastructure.
- Load test demonstrates agreed p95/p99/error SLOs at 10,000 requests/minute for a documented traffic mix and burst profile.
- Worker throughput, queue age, AI-provider limits and cost per completed workflow are measured.
- Human release review approves the target environment.

## Required test matrix

| Area | Required cases |
|---|---|
| URL intake | Invalid URL, credential URL, private IP, IPv6, redirects, DNS rebinding, oversized response |
| Extraction | JSON-LD, malformed HTML, JS-only page, blocked page, expired listing, source-policy denial |
| Extension | Active-tab permission, snapshot confirmation, replayed handoff, malformed/oversized snapshot |
| Candidate facts | Verified match, not evidenced, confirmed gap, conflicting facts, unknown screening answer |
| Materials | Provenance, unsupported-claim detection, review/reject, storage authorization, malware controls |
| Tenancy | Cross-user/tenant read, write, retry, cancel, download and execution denial |
| Queue | Duplicate delivery, worker crash, lease expiry, poison job, dead-letter and recovery |
| Execution | Missing/revoked consent, unsupported adapter, CAPTCHA/MFA, partial fill, timeout, unknown outcome |
| Scale | Representative traffic mix, bursts, queue saturation, provider throttling, database pool exhaustion |
| Privacy | Log redaction, retention expiry, deletion/export, cache isolation |

## Cross-project release blockers

Instant Apply does not supersede the existing JobPilot release checklist. The following remain separate gates until verified:

- pnpm lockfile, clean frozen install and green CI.
- Native `better-sqlite3` verification.
- Approved live job source for discovery/collection; user-submitted job URL processing does not grant listing redistribution rights.
- Real email delivery and real ClamAV verification.
- PostgreSQL persistence and private object storage.
- Production backup/recovery, security review, accessibility review and production deployment smoke tests.

See `Stack And APIs Planning.txt` source checklist as recorded in the project handoff; update `memory.md` only with newly verified evidence.

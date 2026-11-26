# Instant Apply — Phase Plan

**Status (2026-11-26):** IA-1 browser, HTTP, recovery and hermetic HTTPS acceptance passed on commit `a04cfd8383f3d4e27cc5e49882d0210448299173` in CI run #305 (run ID `45862588654`), on Node 24 and 26 plus Chromium browser E2E. Live staging run #1 (run ID `45861327851`) passed PolicyMe/Lever and Entefy/Lever; OpenAI/Ashby was skipped as disabled. A separate retry-rate-limit control and its test were added afterward; latest-head CI is pending before IA-1 is declared accepted. PR #5 remains open/draft/unmerged. See [`docs/PROJECT_STATUS.md`](../PROJECT_STATUS.md) for the consolidated snapshot.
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

**Implementation added on feature branch; exit criteria not yet approved.**

Implemented code includes authenticated tenant-scoped intake, required page-processing consent, URL validation with pinned public IPv4 connections, redirect and response bounds, JSON-LD/metadata extraction, a persisted SQLite outbox, session polling, retry/cancel routes, and launcher/review pages. Existing automated tests cover URL rejection, JSON-LD normalization, idempotency, persisted processing, tenant isolation, DNS rebinding/pinned connection and unsafe redirects. A dedicated hermetic local HTTPS acceptance harness now exercises the real Node HTTPS request path with a local TLS server; it passed as an explicit blocking CI step on Node 24 and 26 in run #256. The separate non-blocking staging suite now loads the committed reviewed probe list by default (with `JOBPILOT_STAGING_PROBE_URLS` as an override); its first live run passed both enabled Lever pages using JSON-LD. New tests now cover the HTTP success/idempotency/retry/cancel/owner-isolation paths, real API-process restart recovery, and browser login/consent/launcher/failure/progress/session review. These newly added acceptance tests are awaiting CI verification on the latest branch head.

**Deliverables**
- Add versioned intake/session contracts and authenticated API route.
- Implement URL parser, allow/deny policy, DNS and connection-time destination enforcement, redirect validation and response bounds.
- Persist tenant/user-scoped intake with idempotency.
- Add durable queue/outbox acceptance semantics before returning `202`.
- Build launcher page with authentication handoff and progress/status view.
- Add session retrieval, cancellation and safe retry rules.

**Exit criteria**
- Valid public HTTPS fixture creates one intake; duplicate request is idempotent.
- Invalid/private/loopback/link-local/reserved and unsafe redirect targets are blocked.
- DNS rebinding/TOCTOU test passes against the actual network adapter.
- Accepted work survives API and worker restart; a dedicated API-process restart integration test now exercises pending-outbox recovery.
- Cross-user/tenant access tests pass at HTTP level for session read, retry and cancel.
- `pnpm test:network` passes on Node 24 and Node 26 in CI using the hermetic local HTTPS server; no public network is required.
- Public-page staging probes are separate, sequential, capped at five URLs, and non-blocking; anti-bot or markup drift is reported as a warning, never bypassed.
- Existing CI and checks remain green, including the browser acceptance job.

See [`docs/instant-apply-network-acceptance.md`](../instant-apply-network-acceptance.md) for the mandatory hermetic HTTPS gate and separate non-blocking public-page probe policy.

## Phase IA-2 — Extraction and browser extension

**Architecture rule:** the extension is a second client/entry point into the same modular-monolith intake application service and API. It must not introduce a second backend, duplicate session/application lifecycle, separate job persistence, or an alternate consent model. Both web launcher and extension must create the same tenant/user-owned intake session and outbox work item.

**Recommended authentication design:** a short-lived, single-use handoff code bound to the authenticated JobPilot user, extension client ID, nonce and PKCE challenge; hash the code server-side, expire it quickly, reject replay, and exchange it for a narrowly scoped short-lived extension token. Keep the token in `chrome.storage.session`, never sync/local storage. This is a recommendation, not an approved implementation decision yet.

**Deliverables**
- Reuse the structured-data JobPosting parser, bounded HTTP adapter, normalized extraction contract and existing intake/session/outbox lifecycle implemented in IA-1.
- Treat the extension as an entry-point adapter: capture a bounded page snapshot after a user gesture, validate it at the server boundary, then pass it through the same intake application service. The extension must not persist or create its own application/session records.
- Chrome Manifest V3 extension using user-gesture active-tab access.
- Versioned, bounded page snapshot schema and user confirmation.
- Secure one-time handoff with PKCE binding (recommended) or full OAuth Authorization Code + PKCE, subject to the auth design decision.
- Same server intake pipeline for launcher and extension.

**Exit criteria**
- Both entry points create equivalent normalized sessions.
- Unsupported pages fail with an actionable state.
- Extension permission, auth replay, malformed payload and size-limit tests pass.
- No cookies, passwords or unrelated page data are collected.
- Source terms and retention policy are recorded for each extraction adapter.

## Phase IA-3 — Matching and application materials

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

# JobPilot Implementation Phases

> **Current consolidated status:** see [`docs/PROJECT_STATUS.md`](docs/PROJECT_STATUS.md). This phase plan owns delivery goals and exit criteria; `memory.md` owns historical verification evidence. The status snapshot supersedes older status sentences in this file where runtime/CI evidence has since changed.

This file is the implementation source of truth. `memory.md` records the actual progress and evidence. A phase is not complete merely because its files exist: its exit criteria must be met and the test evidence recorded.

## Phase 0 — Foundation and domain contracts
**Goal:** Establish a runnable pnpm workspace, API scaffold, application lifecycle contracts, repeatable checks, and safe development defaults.

Deliverables:
- pnpm workspace and documented Node.js requirement.
- TypeScript domain contracts and application lifecycle state machine.
- Minimal local HTTP API with health, create, list, detail, and status-transition endpoints.
- Per-user record scoping, input validation, and internal idempotency-key handling.
- Tests for lifecycle, validation, idempotency, and ownership isolation.
- `memory.md` progress log and this phase plan.

Exit criteria:
- Project structure check passes.
- Unit tests pass.
- API starts locally and `/health` returns `200`.
- Create/list/state transition smoke test succeeds.
- Limitations are documented: in-memory persistence and development-only identity header are not production-safe.

## Phase 1 — Identity, tenancy, and profile/CV data
**Goal:** Implement account security, tenant isolation, profile facts, CV metadata/storage, and persistent application records.

Implemented in the sandbox:
- Email/password registration with per-user `scrypt` password hashes and normalized unique email addresses.
- Email verification required before login; high-entropy one-time tokens are hashed at rest and expire after one hour.
- Password-reset request/confirmation with a generic public response, one-time expiring tokens, and revocation of all active sessions on reset.
- Opaque random session tokens stored only as SHA-256 hashes; HttpOnly, SameSite=Strict cookies, Secure in production, logout, and rotating session renewal.
- Database-backed rate limits for registration, login, verification, password reset, and session renewal.
- CSRF origin validation for cookie-authenticated state-changing requests; production requires `APP_ORIGIN`.
- SQLite schema migrations and foreign keys for tenants, users, sessions, account tokens, rate limits, profile facts, CV metadata, applications, and idempotency records.
- Supported `better-sqlite3` driver declared and selected when installed. Experimental `node:sqlite` is allowed only as a local test fallback; production startup refuses the fallback.
- Profile facts are scoped by user + tenant and any edit resets `verified` to false.
- CV upload/list/delete endpoints; 5 MiB limit; PDF signature and DOCX ZIP directory checks; randomized storage keys; private local directory and restrictive permissions; production fails closed unless ClamAV scans cleanly.
- Application records and idempotency keys persist in SQLite for authenticated users; reads/status changes are scoped by both user and tenant.
- Development identity header remains local-only and is unavailable when `NODE_ENV=production`.
- Security review document, environment template, and integration smoke verification.

Verification evidence (2026-10-13):
- Node tests: **23 passed, 0 failed** using `node --experimental-strip-types --test`.
- Strict TypeScript `tsc --noEmit`: passed using the globally available compiler and Node type declarations.
- Project structure check and Python syntax check: passed.
- HTTP integration verifies registration, mock email webhook payload/authentication, verification, login, CSRF rejection, profile facts, job discovery APIs, application idempotency, tenant isolation, CV upload/list, session renewal, and logout.
- CV scanner fail-closed behavior is tested with fake `clamscan` executables (missing, infected, clean); a real ClamAV deployment has not been tested.

**Production verification remains partially blocked:** the real email provider and ClamAV service are not configured. (Resolved 2026-11-25: pnpm lockfile committed and `better-sqlite3` installed and tested; see `memory.md`.) See `memory.md` for each gate and evidence. Phase 1 implementation is complete, but do not mark production verification complete until these external gates pass.

Exit criteria for full production verification:
- [x] Install and test with the supported `better-sqlite3` driver (2026-11-25, Node 22.16.0, clean frozen install).
- [x] Auth, application persistence, and tenant isolation tests pass on `better-sqlite3`.
- [pass with mock; live gate blocked] CV scanner failure behavior is safe; validate with real ClamAV and known clean/infected test files.
- [pass with mock; live gate blocked] Email webhook contract is verified; validate real-provider delivery, retries, domain authentication, and monitoring.
- [not run] Production-mode startup, Secure-cookie behavior, and `APP_ORIGIN` checks require the supported driver and deployment-like environment.
- Initial production is intentionally single-instance SQLite under ADR-0002. PostgreSQL and private shared object storage are required only if a reviewed scale-out decision introduces multiple API instances.

## Phase 2 — Job discovery and tracking
**Implementation status: Core collector, job APIs, freshness handling, and source health implemented. Exit gate blocked by source authorization.**

Completed:
- HTTPX JSON-feed adapter with permission/attribution/terms review metadata, HTTPS and exact host allowlist, bounded response/timeouts, redirect refusal, disabled-by-default source, conditional requests, bounded retries, 401/403 disablement, and 429 cooldown.
- Normalization, URL/date validation, stable source/external ID deduplication, content hashes, source-run audit, and retention-window deactivation for stale listings.
- Job listing/detail, bounded filters/pagination, attribution, tenant-scoped saved-job tracking, and admin-token-protected source health endpoint.
- Fixture tests for normalization, deduplication, stale-job deactivation, 403/429, 304, and transient failures.
- Source review of Remotive's official public API terms; not activated because the product's sign-in-gated listing flow may conflict with its terms. Written permission is needed for that use case.

Blocked exit criteria:
- No real source is enabled. Obtain written permission for a source that covers JobPilot's display model, attribution, storage, retention, quotas, and commercial use, then verify its live schema. Do not mark Phase 2 fully closed until this gate passes.
- Scrapling/Crawl4AI are optional only if an approved source requires HTML/browser extraction. CloakBrowser remains disabled and is not an evasion mechanism.

## Phase 3 — Matching and document generation
**Implementation status: Baseline complete; quality remains a product iteration.**

Completed:
- Deterministic explainable scoring against explicit profile facts, preferred keywords, work modes, and locations. Scores are advisory and do not infer protected attributes.
- Draft cover-letter generation based on explicit profile facts and job metadata, with claim provenance, verification status, and warnings when facts are missing/unverified.
- Persisted generated materials with owner/tenant scoping and `NEEDS_USER_REVIEW`, `APPROVED`, `REJECTED` review states.
- Unit and HTTP integration tests for match scoring, claim provenance, no-invention behavior, review status, and tenant isolation.

Limitations: this is a deterministic baseline, not an LLM-powered CV editor, semantic embedding ranker, or recruiter-quality guarantee. Add richer evaluation sets and human feedback before making quality claims.

## Phase 4 — Authorized application assistance
**Implementation status: Safe user-guided workflow implemented; automated ATS adapters intentionally not enabled.**

Completed:
- Adapter registry states and a `manual-web` adapter marked `USER_GUIDED_ONLY`, with documented limitations and success signals. `supportsSubmit` is hard-coded false.
- Explicit consent check, scoped/expiring consent validation utility, prepare endpoint, and application preparation audit event.
- Prepare endpoint returns the employer apply URL for the user to open themselves; it does not fill forms or submit them.
- Submission outcome reconciliation maps ambiguous outcomes to `SUBMISSION_UNKNOWN`; tests prevent blind retries.
- Idempotent application preparation and cross-tenant tests.

Blocked/intentional non-goals:
- No ATS-specific form-fill/submit integration is enabled because no integration authorization, stable official interface, or end-to-end success signal has been validated. Do not implement stealth, CAPTCHA bypass, private-endpoint reverse engineering, or credential capture.
- A user-facing UI must make review, cancellation, and handoff explicit before the workflow is considered product-complete.

## Phase 5 — Production readiness and distribution
**Implementation status: Local readiness assets implemented; production release gate remains blocked.**

Completed:
- Production runbook and incident-response outline.
- SQLite backup/restore-check script using `VACUUM INTO`, integrity checks, and temporary restored-copy validation; local drill passed.
- Deferred PostgreSQL scale-out evaluation plan; SQLite remains the selected initial production database under ADR-0002.
- Source health endpoint, source quota/retention metadata, rate-limit guards, and disabled-by-default external sources.
- `/health` liveness and `/ready` database-readiness endpoints; API bind host is configurable, with loopback as the development default and a container-compatible production default.
- Email webhook delivery has a five-second request timeout, one bounded retry for transient network/5xx failures, and a stable idempotency key for compatible providers; integration test covers 503-then-202.
- GitHub Actions CI now reports the test suite, TypeScript check, and repository structure check as separate gates. Node uses 22.16.0; pnpm is pinned to 10.18.3; pnpm store and Python pip dependencies are cached. `pnpm-lock.yaml` is committed, installs use `--frozen-lockfile`, and the pnpm cache key hashes the lockfile (2026-11-25). Clean frozen install and all three gates verified locally; GitHub Actions green (run 45592161201).
- Smoke-load script with configurable concurrency/request count and latency percentiles; it reports measurements without claiming an SLO.

Blocked before production:
- Single-instance SQLite is the accepted initial deployment model, not a blocker. Production still requires durable persistent storage, verified WAL/busy-timeout behavior, coordinated database/CV backups, and tested recovery. PostgreSQL, private shared object storage and multi-host workers are deferred until measured scale or availability requirements justify them. Instant Apply now uses a separate same-host worker process backed by the existing SQLite outbox (M4.3).
- Real email delivery, real ClamAV scanning, production Secure-cookie/CSRF checks, remote backup durability/restore objectives, accessibility, external security review, and representative load tests remain unverified. The retry/timeout behavior is covered only against a local mock webhook.
- No production SLO or launch approval is claimed. Follow `docs/operations/production-runbook.md` and ADR-0002. The PostgreSQL plan is a deferred future reference, not a current release gate.

## 2026-11-20 — Hybrid execution architecture decision

- [x] Accepted ADR-0001: Model C, hybrid human-supervised autonomy.
- [x] Documented `MANUAL`, `APPROVAL_REQUIRED` and bounded `AUTONOMOUS` modes; intended product default is `APPROVAL_REQUIRED`.
- [x] Documented proposed execution domain records, enforcement precedence, auditability, limits and failure semantics.
- [x] Persist per-user/tenant execution preferences and scoped consent through authenticated APIs in migration 004 and the authenticated API routes (tests added; verification pending).
- [ ] Implement backend policy evaluation, execution orchestrator, lifecycle transitions and durable audit events.
- [ ] Implement pause/cancel/revocation and server-enforced budgets.
- [ ] Keep current `manual-web` adapter user-guided until a provider integration is authorized and verified end-to-end.
- [ ] Add ATS adapters only after authorization, supported interface, confirmation signals and safety tests are established.

**Important:** This is an architecture/documentation decision only. It does not mean autonomous execution, form filling, or ATS submission has been implemented.

## Rules
- Complete phases in order unless `memory.md` documents a reviewed dependency exception.
- Update `memory.md` only with work actually completed and test evidence actually observed.
- Do not claim production readiness from local smoke tests.
- Keep platform automation limited to authorized workflows and user consent.


## 2026-10-14 application confirmation preference

- [x] Confirmation required by default (`requireApplicationConfirmation: true`).
- [x] CLI commands added for reading/updating confirmation-required and auto-submit preference.
- [x] Shared fail-closed automatic-submission policy helper and unit tests added.
- [x] Documentation states adapter/source authorization and platform confirmation requirements override the global preference.
- [ ] Future settings UI and authenticated per-user persistence remain unimplemented.
- [ ] Automatic submission remains disabled in practice until an adapter has verified authorization, submission capability, and end-to-end success signals.


## 2026-10-14 GitHub publication gate

- [x] Verified `saturnarians/Jobpilot` exists, is private, and the connected GitHub account has push permission.
- [x] Ran local Node tests (33/33), Python collector tests (24/24), and project structure check (40 required files).
- [x] Basic secret-pattern scan found no common token/private-key patterns; this is not a full security audit.
- [x] Fixed `.gitignore` to retain nested `*.example` environment templates while continuing to ignore real environment files.
- [x] Publish source tree: `main` and feature branches are on GitHub (verified 2026-11-25).
- [x] CI runs on GitHub. Earlier runs failed on the missing native binding and a TS2769 typecheck error; both fixed 2026-11-25; run 45592161201 passed.


## Product strategy alignment — required for all remaining phases

The adopted product decision is recorded in `docs/product-strategy.md` and `docs/marketing-strategy.md`. All phase planning and implementation must align with:
- Trusted automation only for explicitly pre-authorized, supported portals after all safety and provider-permission gates pass.
- Nigeria-first candidates plus global remote roles only when candidate eligibility is established.
- North-star metric: interviews earned per 100 confirmed/eligible submitted applications, with raw numerator, denominator, cohort maturity, and outcome-capture rate visible.

### Strategy-aligned delivery sequence
1. **Evidence-backed foundation:** clean install/CI, tenant-safe data, verified profile facts, provenance-aware materials, lifecycle/idempotency, audit records, and outcome-event contracts.
2. **Authorized discovery and baseline:** enable one real source only after policy review; establish freshness, eligibility quality, and interview-outcome capture.
3. **Review-first portal adapter:** start with a documented permitted integration; build adapter capabilities, scoped authorization, pause/cancel, sensitive-field review, submission reconciliation, and tests for unknown outcomes.
4. **Trusted automation pilot:** permit auto-submit only for a single adapter/action that passes every gate in `docs/automation-safety.md`; opt-in cohort, bounded budgets, kill switch, monitoring, and incident procedure required.
5. **Optimize interview yield:** evaluate mature cohorts and improve matching/personalization without weakening factuality, eligibility, consent, or safety gates.
6. **Production and scale:** verify the accepted single-instance SQLite foundation, private storage, real email, malware scanning, secrets, backups, observability, load/security tests, privacy/retention and deployment gates. Managed PostgreSQL and shared object storage are deferred until a reviewed scale-out decision.

This strategy sequence does not replace the detailed phase exit criteria above. No phase is complete without recorded evidence. The current product does not yet have an enabled automatic-submission adapter, and the repository is not approved for public production.

## Interview-outcome integration: Gmail + Outlook (Proposed)

**Status: Planned, not implemented.** This work must not be marked complete based on design or mock tests alone.

### Phase A — Domain contract and persistence
- Define provider-neutral outcome/event types, supported outcome categories, evidence provenance, confidence-policy version, sync state, and correction/deletion semantics.
- Reuse existing application records and persistence abstractions. Add migrations/repository support only after inspecting the current schema and adapter. Do not assume PostgreSQL is already wired into production.
- Keep application submission status separate from interview/rejection/offer outcome events.
- Define idempotency keys and unique constraints so a message cannot produce duplicate outcome events.
- Exit criteria: contract tests, migration/repository tests, tenant-isolation tests, duplicate-processing tests, and documented retention rules pass.

### Phase B — Provider adapters
- Implement Gmail and Outlook/Microsoft Graph as separate adapters behind one interface; provider-specific OAuth, scopes, pagination/delta sync, rate limits, errors, and revocation remain adapter-owned.
- Begin with mock servers and sanitized fixtures. Do not use real mailboxes in tests.
- Request least-privilege scopes, keep tokens server-side and encrypted at rest, and implement disconnect/revoke and deletion paths.
- Exit criteria: both adapters pass contract tests for pagination, incremental sync, expiry/revocation, throttling, retries, malformed messages, and partial failure. Real-provider rollout remains blocked until OAuth/provider verification and privacy review are complete.

### Phase C — Outcome detection and confidence policy
- Match messages only to applications owned by the connected user/tenant.
- Use a versioned, testable confidence policy. High-confidence events may be recorded automatically; medium/low-confidence cases become review suggestions.
- Use conservative evidence features and do not store full message bodies by default.
- Exit criteria: labeled fixture set, precision/false-positive evaluation, threshold documented, idempotent reprocessing, and explicit tests for ambiguous messages and prompt-injection-like content.

### Phase D — Corrections, audit, and metrics
- Add controls to correct the outcome, relink the application, dismiss a false positive, or delete the event.
- Preserve a minimal correction audit trail; recalculate interview-yield metrics after corrections.
- Exit criteria: correction authorization tests, audit tests, and metric regression tests pass; user-visible state clearly distinguishes detected, corrected, dismissed, and manually entered outcomes.

### Phase E — Controlled rollout
- Add connection/sync status, safe error handling, manual fallback, rate limits, observability, retention/deletion behavior, and provider disconnect.
- Start with an opt-in pilot and bounded sync volume. Measure precision, false-positive rate, sync success, token/provider failures, correction rate, and outcome-capture rate.
- Exit criteria: real OAuth flows and end-to-end tests pass in a controlled environment; security/privacy review is signed off; rollback and disconnect procedures are tested.

### Dependencies and non-goals
- This plan does not require a new microservice, queue, database, or calendar integration at the outset.
- Existing CI/dependency failures must be fixed before using CI as trustworthy verification.
- Calendar integration remains out of scope until evidence shows it materially improves interview-outcome capture.

## LLM integration and cost controls (Proposed)

**Current status:** Core matching and draft generation are deterministic; no live LLM provider/model has been verified in the code. Do not describe JobPilot as LLM-powered until a configured adapter and tests exist.

1. Add a provider-neutral text-generation interface and one optional provider adapter selected by server-side configuration. Keep provider credentials out of the browser.
2. Use LLMs only for tasks that benefit from language understanding: rewriting user-approved facts into tailored application materials, extracting structured outcome candidates from minimized email metadata/snippets, and explaining ambiguous job descriptions. Do not use an LLM as the source of truth for eligibility, authorization, submission status, or high-confidence outcome recording.
3. Keep deterministic rules as the fallback when the provider is absent, rate-limited, or over budget. LLM output must be schema-validated and claim-grounded; never invent profile facts.
4. Add per-user quotas, input/output token limits, request timeouts, bounded retries, cost telemetry, and a hard monthly spend cap. Do not send full CVs or full email bodies by default. Use only provider plans/settings suitable for the data classification and privacy commitments.
5. Exit criteria: mocked provider contract tests, prompt-injection tests, schema-validation tests, no-secret/log-redaction checks, spend-limit tests, and measured quality/cost against deterministic baseline. Live provider testing remains opt-in until credentials and privacy terms are reviewed.



## Instant Apply — proposed feature phases

Instant Apply has a separate evidence-gated plan so it does not silently change the status of the existing job-discovery and production-readiness phases. The detailed deliverables, acceptance matrix and exit criteria are in [`docs/phases/instant-apply.md`](docs/phases/instant-apply.md). **No Instant Apply phase is complete or implemented by this documentation change.**

- [ ] IA-0 — Reconcile foundation and contracts. (CI/lockfile/native SQLite blockers fixed; Node 24/26 CI verified in run #199; contract reconciliation remains.)
- [ ] IA-1 — Secure URL intake, durable acknowledgement and launcher. (Implemented on feature branch; acceptance exit remains pending.)
- [ ] IA-2 — Manifest V3 extension and bounded browser snapshot intake. (Structured/HTTP extraction was implemented as part of IA-1; extension remains unimplemented.)
- [ ] IA-3 — Explainable matching and provenance-aware materials using existing services.
- [ ] IA-4 — Guided and assisted execution using the existing execution model.
- [ ] IA-5 — One authorized ATS integration, only after permission and verification.
- [ ] IA-6 — PostgreSQL, durable workers, private storage, security review and measured production capacity.

Phase completion requires the evidence in the feature phase plan and updates to `memory.md`; checkboxes are not proof.

## M4.3 — Separate-process SQLite worker execution

**Status: In progress — core implementation and CI are verified; production operational evidence remains open.**

**Accepted deployment shape**
- Exactly one API process and a separate Instant Apply worker process run on the same host.
- Both processes open the same JOBPILOT_DB_PATH on durable local persistent storage. SQLite WAL and the bounded busy timeout remain enabled.
- The worker is not an API replica. Do not share the SQLite file across hosts, network filesystems or multiple API replicas.
- The queue remains the transactional instant_apply_outbox; no Redis, Kafka, managed queue or microservice is introduced.

**Implementation**
- pnpm worker starts apps/worker/src/main.ts; the API only commits intake/retry state and returns. Inline execution remains available only in NODE_ENV=test for legacy HTTP test harnesses.
- Migration 013 adds lease_owner, max_attempts, safe error codes and dead_lettered_at.
- Claims are transactionally serialized by SQLite BEGIN IMMEDIATE; lease_owner fences stale workers from completing work after another worker has reclaimed it.
- Delivery is at-least-once. Handlers must remain idempotent; exactly-once execution is not promised.
- Transient extraction failures use bounded exponential backoff with jitter (default five attempts, 1-second base and 15-minute cap). Exhausted or expired final attempts move to terminal FAILED with a dead-letter timestamp. A user-authorized retry resets the attempt budget.
- Startup migrations re-check their version after acquiring the SQLite write lock so API and worker can start concurrently without applying the same additive migration twice.
- Worker logs contain lifecycle events and error classes only; job URLs, page content and secrets are not logged.

**Exit criteria**
- [x] Node 24 and 26 CI passes all existing tests, new worker tests, TypeScript and project checks (run #609, head `eba4449c64f070692df59963574fa92c9cd98159`).
- [x] Two independent SQLite connections cannot claim the same live lease.
- [x] Transient failures retry and eventually complete; exhausted jobs are dead-lettered; owner-authorized retry recovers them.
- [x] Separate worker processes consume outbox items created by another process using the same database file without duplicate claims.
- [x] API process restart does not lose queued work; a restarted worker process reclaims expired leases; exhausted crashed claims are dead-lettered; stale-worker fencing is tested.
- [x] Graceful SIGTERM/SIGINT shutdown closes the worker database connection (child-process acceptance tests).
- [x] Production runbook documents one API plus same-host worker, shared local DB path, persistent storage, backup/restore and monitoring.
- [ ] Representative contention, queue-age, throughput and failure-injection evidence is recorded before production approval.

**Known limitations**
- This is single-host process isolation, not high availability or horizontal scaling.
- SQLite remains a single-writer database. Worker concurrency must be bounded and measured.
- Public production readiness and the 10,000 requests/minute objective remain unverified.

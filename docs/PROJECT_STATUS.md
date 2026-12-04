# JobPilot — Authoritative Project Status

**Last reconciled:** 2026-11-27  
**Status owner:** Engineering  
**Release posture:** Not approved for public production  
**Main head:** see `git log`; PRs #8–#26 merged, PR #18 (M4.3 worker process) rebased and merged 2026-12-04  
**Merged IA-1 PR:** [#5 — Instant Apply URL Launcher](https://github.com/saturnarians/Jobpilot/pull/5) (merge commit `5f51b6304fc5541ae1f08614262af90bf5649b01`)  
**Merged IA-2 PR:** [#6 — Chrome extension](https://github.com/saturnarians/Jobpilot/pull/6) (merged 2026-11-26; merge commit `e196c15c72ded649cf1caf3de578a2120fd6dbfe`)

> Job Preparation M0 (PR #12) and M1–M3 (PR #13) are merged to `main`. The M3 Chrome side-panel manual smoke test is still outstanding.

> This file is the authoritative **current-status snapshot**. It does not replace detailed product requirements, architecture decisions, API contracts, phase exit criteria, security policy, or the historical progress journal. When this snapshot conflicts with an older status sentence elsewhere, use the evidence and authority rules below, then reconcile the stale document.

## 1. How to read status

| Status | Meaning |
|---|---|
| **Implemented** | Code exists in the inspected branch; this does not by itself prove verification or production readiness. |
| **Verified** | The stated test or operational evidence passed for the named commit/environment. |
| **Partially implemented** | Some required behavior exists, but the complete feature or its exit criteria do not. |
| **Blocked** | Progress depends on an external permission, service, decision, or prerequisite. |
| **Not started** | No implementation evidence has been established. |
| **Not production-ready** | A release gate remains open, even if local functionality exists. |

A feature or phase may be marked complete only when its own exit criteria are satisfied and evidence is recorded in `memory.md`. A green CI run is not proof of live-provider authorization, browser usability, production security, or production capacity.

## 2. Executive status

JobPilot has a working foundation for identity and tenancy, profile/CV data, job APIs and collection infrastructure, explainable matching, draft materials, application tracking, and user-guided application preparation. Instant Apply IA-1 and IA-2 are merged to `main`. IA-2 passed a manual Chrome smoke test once the fixes in PR #7 were applied (post-Disconnect storage check still to confirm); production distribution and platform readiness are separate release gates.

The project is **not production-ready**. The largest remaining gates are an approved live job source, real email and malware-scanner verification, complete Instant Apply acceptance, durable single-host SQLite operations with a separate worker, private file backup/recovery, and release security/performance testing. PostgreSQL and multi-host deployment are deferred under ADR-0002.

| Workstream | Current status | What remains |
|---|---|---|
| Foundation and CI | **Verified on latest main head** | CI run #536 (`45970057934`) passed on main commit `b397cc9`. |
| Identity and tenancy | **Implemented; production verification partial** | Real email delivery, real ClamAV, production-mode auth/cookie/CSRF verification. |
| Job discovery | **Implemented; source activation blocked** | Obtain approval for a source and verify the live feed end-to-end. |
| Matching and materials | **Baseline implemented** | Quality evaluation and Instant Apply workflow integration. |
| Application preparation | **User-guided workflow implemented** | Execution policy/orchestration, pause/cancel and assisted prefill remain incomplete. |
| Instant Apply IA-1 | **Merged; pre-merge acceptance evidence passed** | PR #5 merged to `main` at `5f51b6304fc5541ae1f08614262af90bf5649b01`. CI #320 passed the acceptance suite before merge; post-merge CI #332 exposed the Chromium page-target harness issue described above. |
| Instant Apply IA-2 | **Merged; automated verification passed** | PR #6 merged at `e196c15c72ded649cf1caf3de578a2120fd6dbfe`. Main CI run #433 passed. Manual Chrome smoke test passed with PR #7 fixes; post-Disconnect storage check still to confirm. Remaining: production origin, extension ID, privacy and store review before distribution. |
| M4.3 separate worker | **In progress — core verified** | CI run #609 passed on Node 24/26 (90 passed, 0 failed, 1 skipped per matrix), Python collector tests, browser acceptance, PostgreSQL baseline integration, TypeScript and project checks. Remaining: production supervision, queue-age/worker alerts, durable backup/restore drill, representative contention/load evidence and tenant-fair scheduling review. |
| Production infrastructure | **Not production-ready** | Verify single-host SQLite + API/worker process configuration, durable storage, coordinated database/file backups, monitoring, recovery and deployment. PostgreSQL and horizontal API scaling are deferred. |
| Release certification | **Not started / incomplete** | Security, privacy, accessibility, load/soak, failure-recovery and rollback evidence. |

## 2A. Pre-production checklist

Tick an item only when its evidence is recorded in `memory.md`. Tags: **[done]**, **[in progress]**, **[blocked]** (outside party), **[unverified]** (built, manual check outstanding), **[not started]**.

**Done (merged to `main`)**
- [x] **[done]** IA-1 URL launcher, IA-2 Chrome extension, IA-3a–IA-3d preparation and approval gate.
- [x] **[done]** Job Preparation M0–M3.
- [x] **[done]** M4.2a async persistence port; M4.2b slices for applications, execution settings, auth, extension auth, CV metadata, outcomes, candidate profiles, rate limits, Instant Apply/outbox.

**1. Manual checks**
- [ ] **[unverified]** M3 Chrome side-panel smoke test.
- [ ] **[unverified]** IA-2: extension storage is empty after Disconnect.
- [ ] **[unverified]** Owner run-through of the IA-3d flow (approve drafts → `POST /instant-apply/sessions/:id/prepare`).

**2. M4 leftovers**
- [x] **[done]** Move remaining direct SQL in `apps/api/src/server.ts` behind `DatabasePort` (PR #17, `api-persistence.ts`; CI run #565; `tests/architecture-boundaries.test.ts` blocks regressions).
- [ ] **[not started]** Background worker runs inside the API process (`setInterval` poll in `server.ts`); verify persisted-job recovery after restart. A separate worker process is deferred under ADR-0002.

**3. IA-4 guided and assisted execution**
- [ ] **[not started]** Server-side policy check before each action.
- [ ] **[not started]** Orchestrator for those actions.
- [ ] **[not started]** Append-only audit trail of every step (extend `application_events`).
- [ ] **[not started]** Pause, cancel and revoke.
- [ ] **[in progress]** Prefill only on supported, tested workflows: user-clicked fill with confirmed facts and approved drafts in PR #21; manual Chrome checks outstanding.
- [ ] **[in progress]** Server-side prefill rehearsal (Stagehand, Greenhouse/Lever, never submits) and optional grounded AI drafting merged in PR #23; HTTP API, durable worker and session-page UI on `feat/prefill-rehearsal-api-ui`. See `docs/features/prefill-rehearsal.md`. Live-portal fixtures and adapter enablement outstanding; both adapters registered `DISABLED`.
- [ ] **[not started]** Practice rotation of `JOBPILOT_DATA_ENCRYPTION_KEY` on a staging copy and key backups in place (`docs/operations/encryption-keys.md`).
- [ ] **[in progress]** Billing (Paystack, off until configured), resume editor, data export and account deletion implemented on `feat/resume-editor-billing-account-data`; live Paystack test-mode run and privacy policy outstanding.
- [ ] **[in progress]** Safe handling of `SUBMISSION_UNKNOWN`: implemented for autopilot submit runs (never retried, crashed runs recorded as unknown, duplicates refused) on `feat/autopilot-features-disabled`; autopilot is off by default. See `docs/features/autopilot.md`.

**4. IA-5**
- [ ] **[not started]** One authorized ATS integration.

**5. LLM**
- [ ] **[not started]** No provider yet; all generation is deterministic. Plan: `docs/llm-strategy.md`.

**6. Blocked on outside parties**
- [ ] **[blocked]** Job source with written permission to use its listings.
- [ ] **[blocked]** Real email provider.
- [ ] **[blocked]** Real ClamAV scanner.
- [ ] **[blocked]** Gmail/Outlook interview-outcome detection (planned only).

**7. Production**
- [ ] **[not started]** Verified production SQLite config: WAL and bounded busy timeout.
- [ ] **[not started]** Coordinated database + CV backups and a tested restore.
- [ ] **[not started]** Monitoring and alerts.
- [ ] **[not started]** Security, privacy and accessibility review.
- [ ] **[not started]** Load testing. 10,000 requests/minute is a goal, not a measurement.

## 3. Verified progress and evidence

### 3.1 CI and runtime

- Node.js 24 and 26 are the supported runtime lines; Node 22 is no longer the package engine baseline.
- pnpm is pinned to 10.18.3 and `pnpm-lock.yaml` is committed.
- CI uses frozen dependency installation; `better-sqlite3` install scripts are explicitly permitted by the workspace configuration.
- GitHub Actions CI run **#199** (run ID `45809702196`) passed on both Node 24 and Node 26. Both matrix legs completed dependency installation, Node/Python tests, TypeScript checks and project structure checks.
- Historical run #199 passed against commit `eff8e872f2977c7bc5b76a8bdefb9d037073cbe8`; it did not test later commits.
- Historical runs #215 and #222 passed before the hermetic HTTPS gate was added; they are not evidence for the new network test.
- Run **#250** initially failed on both Node versions because the test transport's injected DNS lookup callback did not honor Node's multi-address `all` callback contract. The callback was corrected rather than weakening the tests.
- Run **#254** passed the first hermetic HTTPS suite on Node 24 and 26. After adding an explicit DNS-rebinding/no-connection assertion, run **#256** passed on both Node 24 and 26 for exact commit `73785688a27122bd2a94473e53c794d577f522e7`.
- Added a network-free CI smoke step for the staging probe runner. Latest run **#262** (run ID `45859100750`) passed on Node 24 and 26 for exact commit `f333e5aa198d08a3f135dfa05ea745c3ef0de0bc`: hermetic HTTPS acceptance, staging runner syntax/skip path, all Node/Python tests, TypeScript and project checks.
- PR #5 was merged to `main` on 2026-11-26. Merge commit: `5f51b6304fc5541ae1f08614262af90bf5649b01`.
- Post-merge CI run #332 failed only in `instant-apply-browser`: Chromium exposed its DevTools endpoint but the harness did not find an initial page target. Both Node matrix jobs passed. A fallback creates an explicit page target; verification is pending on the IA-2 branch.

### 3.2 Existing platform capabilities

The following are documented as implemented in the platform phase plan; verify source and tests before modifying them:

- Account registration, email verification, password reset, session cookies, renewal and logout.
- User/tenant-scoped profile facts, CV metadata/storage and application records.
- Job API, feed-first collector, normalization, deduplication, freshness handling and source health.
- Explainable deterministic matching and provenance-aware draft cover letters with user review.
- User-guided application preparation and application tracking.
- Execution preference and scoped consent persistence.

Important limits:
- A collector implementation does not mean a third-party source is approved or enabled.
- Mock email and fake scanner tests do not prove live email delivery or real ClamAV operation.
- Existing matching is a deterministic baseline, not an LLM/embedding ranker or hiring prediction.
- The `manual-web` adapter is `USER_GUIDED_ONLY` and `supportsSubmit: false`; no automated ATS submission is available.
- Stored `AUTONOMOUS` preference is not operational permission and does not activate automation.

## 3A. URL-driven Job Preparation M0–M3 (merged)

| Milestone | Status | Evidence / remaining gate |
|---|---|---|
| M0 — capability audit | Merged (PR #12) | Repository reuse map, critical gaps, production constraints and docs drift recorded in `docs/features/job-preparation/M0-capability-audit.md` |
| M1 — domain/API/database design | Merged (PR #13) | Architecture, domain model, generation policy, API contract, migration plan and test matrix added under `docs/features/job-preparation/`. Automated CI passed on Node 24/26 and Chromium browser E2E in run #45948590147; manual Chrome side-panel smoke test and review remain. |
| M2 — backend | Merged (PR #13) | Migration 012, CandidateProfileService, explicit profile selection/snapshots, generation preference/consent and provenance fields added. Automated tests, TypeScript checks and project checks passed on Node 24/26 in run #45948590147. |
| M3 — experience | Merged (PR #13) | `/launch?url=` analysis-first, `/prepare?url=` instant-preparation alias, profile/generation controls on the session page, and Chrome side panel reusing the existing PKCE/capture client. Chromium browser E2E passed in run #45948590147; manual Chrome side-panel smoke test remains. |

Design decisions: shared canonical fact library; per-profile fact/CV selection; confirmed profile-specific presentation; immutable profile versions and session snapshots; no implicit profile selection; generation disabled by default and user-triggered only after per-job consent; no employer submission. The feature remains a modular monolith. Single-instance SQLite production verification, coordinated backups and the 10k requests/minute capacity objective remain separate production-readiness gates (ADR-0002 defers PostgreSQL and independent workers).

## 4. Instant Apply status

The detailed feature design and acceptance matrix live in `docs/instant-apply.md`, `docs/instant-apply-security.md`, `docs/phases/instant-apply.md`, and [`docs/instant-apply-network-acceptance.md`](instant-apply-network-acceptance.md).

| Phase | Status | Remaining work |
|---|---|---|
| IA-0 — Foundation/contracts | **Partially complete** | CI, lockfile, native SQLite and Node 24/26 matrix are resolved. Finish contract reconciliation and keep docs aligned with actual source. |
| IA-1 — Secure URL intake/launcher | **Merged to main** | Authenticated URL launcher, intake/session APIs, SQLite outbox and bounded public HTTPS extraction are on main. Main CI run #458 passed; the historical Chromium harness failure was subsequently resolved. |
| IA-2 — Extraction/extension | **Merged to main** | PKCE one-time authorization, scoped short-lived extension token, MV3 capture client and bounded snapshot intake are merged through PR #6. Manual Chrome smoke test passed after follow-up fixes; verify the remaining post-disconnect storage check before release. |
| IA-3 — Matching/materials | **Implemented on main** | Main includes explainable matching, requirement evidence, tailored CV/cover-letter/screening drafts, material review and guided handoff (PRs #8–#11). Job Preparation M1–M3 (PR #13) adds explicit candidate profiles, immutable snapshots, generation consent/budgets and provenance. |
| IA-4 — Guided/assisted execution | **Partially implemented** | Existing user-guided preparation and preference/consent persistence exist. Backend policy evaluation, execution orchestrator, durable lifecycle/audit events, pause/cancel/revocation and safe assisted prefill remain. |
| IA-5 — Authorized ATS | **Not started** | Select one provider only after permission and interface review; implement and verify a narrowly scoped adapter. |
| IA-6 — Production/capacity | **Not started as a complete release slice** | Under ADR-0002: verified single-instance SQLite runtime, persisted background-job recovery, coordinated database/CV backups and restore, security/operational review and measured capacity. PostgreSQL, independent workers and shared object storage are deferred. |

**Status correction (2026-11-27):** The detailed historical IA-2 branch notes below predate PR #6/#7 follow-up merges. Use the table above and the M1–M3 feature documents for current status.

### IA-1 implementation merged to main

- `/login`, `/launch` (including `?url=` prefill) and an owner-scoped session review page.
- Authenticated, tenant-scoped intake/session/retry/cancel API routes.
- Required `Idempotency-Key` and explicit page-processing consent with policy version.
- SQLite session, idempotency and outbox persistence; acknowledgement follows the transaction commit.
- Bounded public HTTPS retrieval, URL checks, public IPv4 validation/pinning, redirect revalidation, response size and timeout bounds.
- schema.org `JobPosting` JSON-LD extraction with metadata fallback; raw HTML is not persisted.
- Tests for URL rejection, extraction, idempotency, owner/tenant isolation, DNS rebinding/pinned connection, unsafe redirects and outbox lease recovery.

### IA-2 implementation recorded on `feat/instant-apply-extension-ia2`

- Added migration 006 for hashed extension authorization codes/access tokens and migration 007 for temporary intake snapshots.
- Added `ExtensionAuthService`: 32-byte one-time code, SHA-256 hash at rest, 60-second expiry, user/tenant/extension/redirect/nonce/PKCE/scope binding, atomic consume, 15-minute opaque token, hash at rest, revocation and password-reset invalidation.
- Added API routes for authorization page, code issuance, exchange and revoke. Extension tokens are restricted to `instant_apply:intake:create` and `instant_apply:sessions:read`; requests are bound to the configured extension ID/origin and owner/tenant.
- Added Manifest V3 popup with activeTab/scripting, optional exact JobPilot server host permission, Chrome Identity handoff, capture preview, explicit consent and `chrome.storage.session` token storage.
- Added bounded extension snapshot validation and normalization through the existing JobPosting parser and intake/outbox lifecycle. Successful extraction and cancellation delete the temporary snapshot.
- Added unit and HTTP integration tests for code hashing, PKCE, wrong client/nonce/verifier, expiry, replay, scope escalation, password reset, snapshot limits, cross-tenant session denial, wrong extension origin and token revocation.
- **Verification pending:** branch CI and a manual unpacked-extension Chrome smoke test. Do not claim IA-2 acceptance until both pass.

### IA-1 operational limitations and evidence

- Historical IA-1 implementation executed the outbox in the API process. M4.3 moves production execution to a separate same-host worker process while retaining SQLite; this is not a horizontally scalable or multi-host queue.
- Historical automated CI run #222 passed on Node 24/26 for commit `545eb48997b90a12dfb8ee020112481775880d6`; it predates the new HTTPS harness and must not be used as evidence that the harness passes.
- `scripts/instant-apply-browser-e2e.mjs` passed in CI run #320 on Node 24/26, covering login, consent enforcement, launcher submission, extraction failure, progress and session review.
- The hermetic HTTPS acceptance harness passed on Node 24/26 in run #320. It exercises trusted/untrusted TLS, redirects, unsafe/private redirect rejection, redirect loops, DNS rebinding rejection before connection, response type/streamed size limits, timeouts and JSON-LD extraction through the real Node HTTPS client.
- The public-page staging workflow is separate and non-blocking. Live run `45861327851` passed PolicyMe/Lever and Entefy/Lever with JSON-LD title/company extraction; OpenAI/Ashby was correctly skipped. The committed JSON is the default configuration; `JOBPILOT_STAGING_PROBE_URLS` is an optional override. No third Ashby candidate was enabled because the official Ashby posting API documentation describes use by an organization to populate its own careers page, not explicit third-party extraction permission.
- `tests/instant-apply-recovery.integration.test.ts` passed in run #305: it starts the API with its worker disabled, commits an intake, restarts the API against the same SQLite database, and verifies the pending outbox item is processed.
- Expanded `tests/api.integration.test.ts` for successful intake/session retrieval, idempotency conflict, retry, cancellation and cross-user read/retry/cancel denial. Added request-ID-only unhandled error logging, generic URL-validation errors and a per-user/tenant retry rate limit. The complete suite passed in run #320.
- Resolve all PR review feedback. Merge only after the acceptance gate is satisfied.

## 5. Remaining work — platform-wide

### A. Job discovery and source authorization

**Why open:** The collector is implemented, but no real source is activated because the intended use, listing display, attribution, storage, retention, quotas and commercial terms have not all been approved.

**Required work:**
1. Review source terms and obtain written permission where required for JobPilot's exact listing model.
2. Record permission basis, terms URL/review date, attribution, permitted storage/retention, rate limits and commercial-use scope.
3. Enable one approved source in a controlled environment.
4. Verify live schema mapping, normalization, deduplication, freshness, attribution, cooldowns, failures and alert delivery.
5. Add Scrapling/Crawl4AI only if an approved source requires them. Keep CloakBrowser disabled; do not use tools to evade access controls.

### B. Identity, email and file security

- Configure a real email provider; verify domain authentication, delivery, retry behavior, bounces and monitoring.
- Deploy real ClamAV and test known clean/infected files plus scanner-unavailable fail-closed behavior.
- Verify production startup, HTTPS, Secure cookies, `APP_ORIGIN`, CSRF, session expiry/revocation and rate limits in a deployment-like environment.
- Verify private file access, tenant/user authorization, deletion and retention.

### C. Database, storage and background processing

- Complete and verify the selected single-instance SQLite runtime: native production driver, persistent private volume, WAL, bounded busy timeout, short transactions and one API instance only.
- Remove remaining direct synchronous SQLite queries from API handlers and finish the async persistence boundary where it improves correctness; this is an engineering-quality task, not a reason to switch databases.
- Implement coordinated private backups for the SQLite database and CV files; encrypt off-instance copies and prove restore against agreed RPO/RTO.
- Verify persisted background-job recovery after API restart. Independent workers, distributed queues and private shared object storage are deferred until measured workload/availability needs justify them.
- Continue tenant-aware quotas, concurrency fairness, idempotency and provider cost controls.

### D. Application workflow and automation

- Complete the execution policy evaluator and orchestrator using the existing application/execution model.
- Enforce separate consent for draft, autofill and submit; check authorization, adapter capability, verified candidate facts, platform confirmation, budgets and challenges server-side.
- Add append-only execution events, pause/cancel/revoke and safe handling of `SUBMISSION_UNKNOWN`.
- Keep guided mode as the default. Never bypass CAPTCHA/MFA, access controls, platform restrictions or use private undocumented ATS endpoints.
- Add one ATS integration only after provider authorization, supported interface and trusted end-to-end confirmation are proven.

### E. Security, quality and production release

- External security and dependency review; auth, authorization, tenant isolation, upload, secrets, abuse and SSRF review.
- Privacy controls: retention, deletion/export, log redaction and cache isolation.
- Accessibility and usability review: keyboard, screen reader, contrast, validation and mobile layouts.
- Representative load/soak/failure-injection tests on production-like infrastructure.
- Production deployment, smoke tests, monitoring/alerts, incident procedures, backup restore and rollback rehearsal.
- Define and measure p95/p99 latency, error rate, worker throughput, queue age, provider limits and cost per completed workflow.

**Capacity target:** 10,000 requests/minute is a design and validation target, not a demonstrated current capacity. It can be claimed only after a representative traffic mix, burst profile and failure scenarios meet agreed SLOs.

## 6. Recommended dependency order

IA-1, IA-2, IA-3 and Job Preparation M0–M3 are merged. Remaining order:

1. **Finish manual acceptance:** M3 Chrome side-panel smoke test and the IA-2 post-Disconnect storage check.
2. **Finish M4.2b:** move the remaining direct synchronous SQL in `apps/api/src/server.ts` (requirement answers, profile facts, material persistence/review, jobs, saved jobs, source health) behind the async `DatabasePort`.
3. **Deliver IA-4:** execution policy evaluation, orchestrator, append-only execution events, pause/cancel/revoke and `SUBMISSION_UNKNOWN` handling on the existing application/execution model.
4. **Authorize one live job source:** prove live discovery end-to-end before adding more sources or collectors.
5. **Verify real external services:** email provider and ClamAV.
6. **Verify the initial production foundation:** one API plus same-host worker using durable single-instance SQLite, backup/restore, job recovery, private CV storage, real email/ClamAV and observability. Revisit PostgreSQL, shared object storage and multi-host workers only when ADR-0002 triggers are met.
7. **Certify release:** security, privacy, accessibility, load/soak, recovery, deployment and rollback.

This order is a recommended dependency path, not a claim that all tasks are independent. Revisit it if a documented dependency or risk changes.

## 7. Architecture and product guardrails

- Keep the current modular monolith with feature modules, DDD boundaries and ports/adapters. Do not split into microservices without measured need.
- Reuse existing identity, tenancy, profile, CV, job, application, matching, material and execution records. Avoid duplicate lifecycle models.
- Use SQLite for the accepted initial single-instance production deployment. PostgreSQL is a deferred option for a reviewed multi-instance scale-out decision; never share a SQLite file across replicas.
- Design for tenant isolation, bounded resource use, idempotency, observability and separately supervised same-host worker processes; measure before increasing worker concurrency.
- Human approval remains the default for consequential application actions.
- Do not invent candidate facts or treat missing evidence as a confirmed gap.
- Do not claim a source, ATS, service, scale target or production deployment is verified without evidence.

## 8. Document ownership and navigation

| Document | Authority |
|---|---|
| **`docs/PROJECT_STATUS.md` (this file)** | Current consolidated status snapshot, blockers, recommended order and release posture. |
| `docs/index.md` | Mandatory agent entry point, document map, rules and authority hierarchy. |
| `PHASES.md` | Platform phase goals, deliverables and exit criteria. |
| `docs/phases/instant-apply.md` | Instant Apply phase deliverables, acceptance matrix and exit criteria. |
| `memory.md` | Append-only progress history and exact verification evidence; do not rewrite history to match this snapshot. |
| `docs/PRD.md` | Platform product requirements and intended user outcomes. |
| `docs/api_contract.md` | Implemented HTTP API behavior and explicitly proposed endpoints. |
| `docs/architecture/system-architecture.md` | Platform architecture direction. |
| `docs/instant-apply.md` / `docs/instant-apply-security.md` | Instant Apply product flow, design and threat model. |
| `docs/job-collection-engine.md` | Collector design, source registry and activation policy. |
| `docs/automation-safety.md` and `docs/adr/0001-hybrid-human-supervised-execution.md` | Automation safety rules and accepted execution decision. |
| `docs/adr/0002-single-instance-sqlite.md` | Accepted single-instance SQLite deployment decision. |
| `docs/features/job-preparation/` | Job Preparation M0–M3 architecture, domain model, API, generation policy, migration plan and test matrix. |
| `docs/operations/production-runbook.md` / `docs/operations/postgres-migration-plan.md` | Operational release procedures and deferred PostgreSQL migration reference. |
| `docs/phase1-security-review.md` | Identity/storage controls and remaining security verification. |
| `docs/internal/readiness/PRD.md`, `docs/architecture.md`, `docs/schema.md`, `docs/DB.md` | Internal Launch Readiness Registry only; not platform-wide JobPilot contracts. |

### Authority and reconciliation rules

1. Security and automation-safety policy set minimum permitted behavior.
2. Product requirements describe intent, not implementation proof.
3. Source code, migrations and automated tests establish current runtime behavior.
4. `PHASES.md` and the Instant Apply phase plan define required deliverables and exit criteria.
5. `memory.md` records what was actually changed and verified.
6. This file summarizes the current state and links to detail. If evidence changes, update this file and append evidence to `memory.md`; do not silently change a planned item to completed.
7. When any document disagrees with source or test evidence, record the conflict, inspect the implementation and tests, and reconcile the relevant documents in the same change.

## 9. Next engineering handoff

**Next action:** Work through items 1–3 of section 6. IA-4 must extend the existing application, execution-preference/consent and `application_events` records; it must not create a parallel lifecycle, and the `manual-web` adapter stays `USER_GUIDED_ONLY`.

The next contributor/agent must:
1. Read `docs/index.md`, this file, `memory.md`, `PHASES.md`, the Instant Apply phase plan, API contract, ADR-0001/0002 and security documents.
2. Branch from current `main` and check the latest main CI run; do not reuse historical run numbers as evidence for later commits.
3. Run the repository's required scripts on Node 24 and 26.
4. Update this snapshot and append to `memory.md` only after verification.


## 2026-11-26 — Staging probe source review

- The committed staging configuration contains three candidate pages: OpenAI/Ashby (disabled after terms review), PolicyMe/Lever (enabled for a narrow public-posting metadata probe), and Entefy/Lever (enabled with metadata-only/no-retention limits).
- The staging workflow loads `scripts/staging-job-probes.json` by default; `JOBPILOT_STAGING_PROBE_URLS` remains an override.
- The OpenAI probe is not requested because OpenAI's Terms of Use prohibit automatic/programmatic extraction from OpenAI services.
- No live staging workflow run has yet been performed after seeding. Treat the active probes as configured, not as live-verified.


## 2026-11-26 — IA-2 merged

- PR #6 merged at `2026-11-26T21:02:31Z`; merge commit `e196c15c72ded649cf1caf3de578a2120fd6dbfe`.
- Current main head observed: `18636ec0ef3ba4565930a1a9b2a88ad56dded5cf`.
- Post-merge CI run #433 (`45895779783`) passed on main.
- Remaining IA-2 validation: manual unpacked Chrome test. Extension currently trusts only `http://127.0.0.1:3000` and `http://localhost:3000`; production distribution requires a reviewed HTTPS origin added to `TRUSTED_API_ORIGINS`, exact optional host permission in the manifest, production extension ID, privacy/permission review and store review.
- Do not claim public production readiness or 10k requests/minute capacity. Initial production gates remain verified single-instance SQLite on durable private storage, same-host API/worker supervision, backup/restore and recovery drills, real email and ClamAV, monitoring, security/accessibility review, and representative load/soak/failure tests. PostgreSQL, shared object storage and multi-host workers remain deferred scale-out options under ADR-0002.

## M4 — Async persistence and experimental PostgreSQL adapter (PostgreSQL deployment deferred)

- Historical work added a PostgreSQL adapter, baseline schema and integration coverage. This is retained as experimental future scale-out work; PostgreSQL is not the selected runtime or a current production prerequisite.
- The local Compose PostgreSQL service has been removed so the default development stack matches the accepted SQLite deployment decision. Existing PostgreSQL adapter artifacts are dormant and must not be mistaken for a fully migrated application.
- SQLite remains the active API database. The async DatabasePort work can continue to reduce synchronous coupling and improve testability, but there is no plan to switch DATABASE_URL or deploy PostgreSQL now.
- No claim is made that the full application is PostgreSQL-ready. Remaining engineering work is to finish the SQLite persistence boundary, remove direct API SQL, prove tenant isolation/idempotency/transaction behavior, and complete durable single-instance operations. PostgreSQL concurrency/cutover work is deferred until ADR-0002 revisit triggers are met.


### M4.2a — Async persistence port

- Added the shared DatabasePort and QueryExecutor contracts with async query, queryOne, execute, executeScript and transaction operations.
- Both PostgresDatabase and SqliteStore implement the same port. SQLite serializes async transactions to protect its single connection while services are converted.
- Added a SQLite adapter test for parameter binding, transaction commit and rollback. CI run #45952970197 passed on Node 24/26, PostgreSQL 18 integration, and Chromium browser E2E. Existing domain services and API routes have not yet been converted; the API still uses its original direct SQLite API.


### M4.2b — First application-service migration slice

- Migrated `ApplicationService` to the asynchronous `DatabasePort`; create/idempotency, tenant-scoped list/get and status transitions now use parameterized async queries and transaction boundaries.
- Status transitions lock the selected row in PostgreSQL (`FOR UPDATE`); SQLite adapter removes that clause because its transaction uses `BEGIN IMMEDIATE` and a serialized single-connection lock.
- Updated API handlers and persistence tests to await the service. This is one service slice only; the remaining services and direct SQL in the API still need migration before PostgreSQL can be selected.


### M4.2b — Execution settings migration slice

- Migrated execution preferences and execution-consent CRUD to async DatabasePort operations.
- API handlers now await preference/consent service calls. Added tests for tenant isolation, default approval-required behavior, grant/list/revoke lifecycle and repeat-revoke rejection.
- Updated persistence port row generics to accept ordinary object interfaces instead of requiring a string index signature.
- Remaining API routes and services still contain synchronous SQLite access; PostgreSQL is not yet selectable for the API.


### M4.2b — Authentication service migration slice

- Migrated registration, login, email verification, password reset, session lookup/rotation/logout and account-token persistence to async DatabasePort operations.
- Registration, verification, password reset and session rotation now use explicit transaction boundaries. Email uniqueness maps PostgreSQL SQLSTATE 23505 and SQLite unique-constraint errors to the existing EMAIL_TAKEN domain error.
- API authentication handlers now await the service. Identity, candidate-profile, CV, extension-auth, outcomes, Instant Apply and raw API SQL migrations remain outstanding.


### M4.2b — Extension authentication migration slice

- Migrated extension authorization-code issuance, atomic PKCE exchange, scoped access-token lookup and revocation to async DatabasePort operations.
- Authorization-code consumption and access-token issuance remain in one transaction; PostgreSQL row locking protects single-use exchange against concurrent replay.
- API handlers and extension-auth tests now await the asynchronous service. Candidate profiles, CV metadata, outcomes, Instant Apply and raw API SQL still require migration.


### M4.2b — CV metadata persistence migration slice

- Migrated CV metadata list/upload/delete operations to async DatabasePort queries and parameterized statements. File bytes remain in the existing private filesystem adapter; object storage is a separate M4.3 concern.
- Scanner failures are now mapped separately from database failures; an upload removes its temporary file if scanning or metadata persistence fails.
- API handlers and CV-storage tests now await the asynchronous operations. CandidateProfileService and its CV association/version refresh remain SQLite-bound until that service migrates.


### M4.2b — Outcome service migration slice

- Migrated outcome detection, idempotency lookup, owner/tenant listing, correction, dismissal, deletion and audit-event writes to async DatabasePort operations.
- Each state change and its audit record now share a transaction; correction/dismissal/deletion lock the outcome row in PostgreSQL to serialize competing updates.
- API handlers and outcome tests now await the asynchronous service. CandidateProfileService, InstantApplyService and direct API SQL remain outstanding.


### M4.2b — Candidate profile migration slice

- Migrated CandidateProfileService list/get/create/update, fact/CV associations, immutable profile versions, session snapshots, profile selection, generation preferences and per-job generation consent to async DatabasePort operations.
- Profile writes, version bumps, session snapshot selection and consent mutations now use database transactions. PostgreSQL row locks protect profile/session mutation races.
- API handlers and profile tests now await the asynchronous service. InstantApplyService and remaining raw API SQL are still SQLite-bound.


### M4.2b — Distributed-safe rate-limit persistence

- Added asynchronous rate-limit consumption to DatabasePort. SQLite uses the serialized transaction adapter; PostgreSQL uses one atomic UPSERT with a returned request count.
- API rate-limit checks now await the persistence port rather than calling the synchronous SQLite store directly. Added SQLite and PostgreSQL integration coverage for window reset and limit enforcement.
- Remaining direct SQL in the API and InstantApplyService are still outstanding; PostgreSQL is not yet the active application database.


### M4.2b — Instant Apply and outbox persistence migration slice

- Migrated InstantApplyService intake creation/idempotency, session reads, cancel/retry, outbox claim/lease, extraction completion/failure and snapshot cleanup to async DatabasePort transactions.
- Outbox claiming uses PostgreSQL row locks and a lease; SQLite uses serialized transactions. Concurrent idempotency conflicts re-read and return the existing session when the payload matches.
- API handlers and Instant Apply tests now await the service. The worker remains an in-process executor; independent durable worker deployment and retry/backoff operations remain M4.3 work.


### M4.2c — API persistence boundary migration (PR #17)

- Added `packages/persistence/src/api-persistence.ts` as an HTTP-facing repository over the existing async `DatabasePort`.
- Removed all direct `store.db`, `prepare`, and raw SQLite transaction access from `apps/api/src/server.ts`. Readiness, profile facts, requirement answers, job search/detail, saved jobs, application audit events, generated materials, generation budgets and source-health reads now go through async persistence methods.
- Profile fact upsert/confirmation and requirement-answer writes use transaction-scoped operations. Generated-material writes recheck the selected session/profile, live consent, material allowlist and generation budget in one transaction. SQLite serializes these writes; a PostgreSQL row lock is retained for a future reviewed adapter migration.
- Added `tests/api-persistence.test.ts` for cross-user/tenant reads and writes, rollback on a failed insert, and concurrent material-budget enforcement. Added `tests/architecture-boundaries.test.ts` to prevent direct database access from returning to API source.
- **Decision preserved:** SQLite remains the initial production database with one API instance. No database cutover, multi-instance deployment, schema migration or API contract change is included.
- **Verification:** CI run #565 passed on head `4cb5b800e07786ee9aa0f2fbf6d402a39ba64427`: Node 24 and 26 each passed the full test suite (83 passed, 0 failed, 1 skipped), TypeScript checks and project checks; the Instant Apply Chromium browser acceptance passed; the PostgreSQL adapter/schema integration job passed; and the added SQLite backup/restore compatibility test passed. The new tenant-isolation, concurrent-budget, rollback and architecture-boundary tests are included in that suite. This verifies the code and local SQLite backup/restore behavior, not production storage durability, real backup retention, load capacity or production deployment.


## 2026-11-27 — M4.3 separate-process SQLite worker (implementation in progress)

**Status: In progress.** Code and documentation are committed to `feat/m4-3-sqlite-worker-process`; CI and separate-process acceptance evidence have not yet been observed. Do not mark M4.3 verified or production-ready until the required gates pass.

- Accepted architecture: one API process and a separate Instant Apply worker process on the same host, sharing the same SQLite database file on durable local storage. No API replicas, multi-host worker, network filesystem, Redis or Kafka.
- Added `apps/worker/src/main.ts` and `pnpm worker`. Production API handlers persist intake/retry state but do not execute queue work. The in-process executor remains enabled only in `NODE_ENV=test` for existing HTTP test harness compatibility.
- Added migration 013 with lease owner, maximum attempts, safe error code and dead-letter timestamp fields. New jobs persist the configured attempt budget.
- Reworked queue claims and completion around a lease-owner fencing token. A stale worker cannot complete an item after another worker has reclaimed its expired lease.
- Added bounded exponential retry with jitter (default maximum five attempts, one-second base, fifteen-minute cap), terminal dead-letter state and owner-authorized retry reset. Delivery remains at-least-once; handlers must be idempotent.
- Hardened SQLite startup migration locking by checking migration versions again after acquiring `BEGIN IMMEDIATE`, avoiding duplicate additive/rebuild migrations when API and worker start concurrently.
- Added worker tests for independent-connection claim exclusion, transient retry, dead-letter/manual recovery and a standalone worker process consuming work written by another process.
- Updated ADR-0002, README, engineering index, phase plan and production runbook to document same-host process isolation and the shared local SQLite path.
- **Verified:** CI run #609 passed on exact head `eba4449c64f070692df59963574fa92c9cd98159`. Node 24 and Node 26 each passed 91 tests (90 passed, 0 failed, 1 skipped), all 26 Python collector tests, TypeScript checks and project checks (67 required files). Hermetic HTTPS acceptance passed (10/10), Chromium Instant Apply browser acceptance passed, and PostgreSQL baseline/adapter integration passed. New worker tests cover independent-connection lease exclusion, retry/backoff, dead-letter/manual recovery, expired lease recovery, stale-worker fencing, two standalone worker processes, API restart recovery and graceful worker shutdown.
- **Still open:** production process supervision, queue-age/worker health alerts, measured queue fairness/concurrency, production WAL/busy-timeout verification, durable backup/restore drill, representative contention/load/soak and incident recovery. No throughput or 10,000 requests/minute claim is made.

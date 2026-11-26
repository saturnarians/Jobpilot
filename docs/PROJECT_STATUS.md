# JobPilot — Authoritative Project Status

**Last reconciled:** 2026-11-26  
**Status owner:** Engineering  
**Release posture:** Not approved for public production  
**Active feature branch:** `feat/instant-apply-url-launcher`  
**Related pull request:** [#5 — Instant Apply URL Launcher](https://github.com/saturnarians/Jobpilot/pull/5) (open, draft, not merged)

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

JobPilot has a working foundation for identity and tenancy, profile/CV data, job APIs and collection infrastructure, explainable matching, draft materials, application tracking, and user-guided application preparation. Instant Apply's URL-launcher vertical slice is implemented on the feature branch.

The project is **not production-ready**. The largest remaining gates are an approved live job source, real email and malware-scanner verification, complete Instant Apply acceptance and extension work, production persistence/storage/workers, and release security/performance testing.

| Workstream | Current status | What remains |
|---|---|---|
| Foundation and CI | **Verified** for current runtime matrix | Latest successful evidence is run #262 (run ID `45859100750`) on commit `f333e5aa198d08a3f135dfa05ea745c3ef0de0bc`: Node 24 and 26 both passed the hermetic HTTPS gate, staging-runner no-network smoke check, full Node/Python tests, TypeScript checks and project checks. |
| Identity and tenancy | **Implemented; production verification partial** | Real email delivery, real ClamAV, production-mode auth/cookie/CSRF verification. |
| Job discovery | **Implemented; source activation blocked** | Obtain approval for a source and verify the live feed end-to-end. |
| Matching and materials | **Baseline implemented** | Quality evaluation and Instant Apply workflow integration. |
| Application preparation | **User-guided workflow implemented** | Execution policy/orchestration, pause/cancel and assisted prefill remain incomplete. |
| Instant Apply IA-1 | **Acceptance complete on feature branch; review/merge pending** | Latest head `c27204db673787e8f56ead2ddc4d487e24575ea7` passed CI run #320 on Node 24/26, including hermetic HTTPS, all tests, TypeScript, project checks, browser E2E and retry rate-limit coverage. Live staging run #1 passed both enabled Lever probes. PR #5 is ready for review, open and unmerged. |
| Instant Apply IA-2 | **Partially implemented** | Structured extraction exists in IA-1; Chrome extension and snapshot intake are not started. |
| Production infrastructure | **Not production-ready** | PostgreSQL, scalable workers, private object storage, backups, monitoring and deployment. |
| Release certification | **Not started / incomplete** | Security, privacy, accessibility, load/soak, failure-recovery and rollback evidence. |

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
- PR #5 has no submitted reviews or inline review threads as of 2026-11-26. GitHub reports it mergeable; it remains draft and IA-1 acceptance is not fully approved.
- PR #5 remains open and draft; it has not been merged to `main`.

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

## 4. Instant Apply status

The detailed feature design and acceptance matrix live in `docs/instant-apply.md`, `docs/instant-apply-security.md`, `docs/phases/instant-apply.md`, and [`docs/instant-apply-network-acceptance.md`](instant-apply-network-acceptance.md).

| Phase | Status | Remaining work |
|---|---|---|
| IA-0 — Foundation/contracts | **Partially complete** | CI, lockfile, native SQLite and Node 24/26 matrix are resolved. Finish contract reconciliation and keep docs aligned with actual source. |
| IA-1 — Secure URL intake/launcher | **Implemented; exit not approved** | Resolve PR #5 review feedback and merge after approval; IA-1 acceptance evidence is complete on the feature branch. |
| IA-2 — Extraction/extension | **Partially implemented** | JSON-LD and bounded HTTP extraction landed as part of IA-1. Chrome MV3 extension, bounded page snapshot, user confirmation and secure extension handoff remain unimplemented. |
| IA-3 — Matching/materials | **Existing baseline; IA workflow not implemented** | Orchestrate existing matching/profile/CV/material services; add evidence states, provenance and reviewed output within the Instant Apply session. |
| IA-4 — Guided/assisted execution | **Partially implemented** | Existing user-guided preparation and preference/consent persistence exist. Backend policy evaluation, execution orchestrator, durable lifecycle/audit events, pause/cancel/revocation and safe assisted prefill remain. |
| IA-5 — Authorized ATS | **Not started** | Select one provider only after permission and interface review; implement and verify a narrowly scoped adapter. |
| IA-6 — Production/capacity | **Not started as a complete release slice** | PostgreSQL, durable independent workers, private object storage, distributed limits, security/operational review and measured capacity. |

### IA-1 implementation recorded on the feature branch

- `/login`, `/launch` (including `?url=` prefill) and an owner-scoped session review page.
- Authenticated, tenant-scoped intake/session/retry/cancel API routes.
- Required `Idempotency-Key` and explicit page-processing consent with policy version.
- SQLite session, idempotency and outbox persistence; acknowledgement follows the transaction commit.
- Bounded public HTTPS retrieval, URL checks, public IPv4 validation/pinning, redirect revalidation, response size and timeout bounds.
- schema.org `JobPosting` JSON-LD extraction with metadata fallback; raw HTML is not persisted.
- Tests for URL rejection, extraction, idempotency, owner/tenant isolation, DNS rebinding/pinned connection, unsafe redirects and outbox lease recovery.

### IA-1 limitations and acceptance evidence still required

- The current outbox executor runs inside the API process and SQLite is single-node oriented; it is not a horizontally scalable production queue.
- Historical automated CI run #222 passed on Node 24/26 for commit `545eb48997b90a12dfb8ee020112481775880d6`; it predates the new HTTPS harness and must not be used as evidence that the harness passes.
- Added `scripts/instant-apply-browser-e2e.mjs` and a dedicated CI browser job covering login, consent enforcement, launcher submission, extraction failure, progress and session review. Await latest-head CI before treating it as passed.
- The hermetic HTTPS acceptance harness passed on Node 24/26 in run #305. It exercises trusted/untrusted TLS, redirects, unsafe/private redirect rejection, redirect loops, DNS rebinding rejection before connection, response type/streamed size limits, timeouts and JSON-LD extraction through the real Node HTTPS client.
- The public-page staging workflow is separate and non-blocking. Live run `45861327851` passed PolicyMe/Lever and Entefy/Lever with JSON-LD title/company extraction; OpenAI/Ashby was correctly skipped. The committed JSON is the default configuration; `JOBPILOT_STAGING_PROBE_URLS` is an optional override. No third Ashby candidate was enabled because the official Ashby posting API documentation describes use by an organization to populate its own careers page, not explicit third-party extraction permission.
- `tests/instant-apply-recovery.integration.test.ts` passed in run #305: it starts the API with its worker disabled, commits an intake, restarts the API against the same SQLite database, and verifies the pending outbox item is processed.
- Expanded `tests/api.integration.test.ts` for successful intake/session retrieval, idempotency conflict, retry, cancellation and cross-user read/retry/cancel denial. Added request-ID-only unhandled error logging, generic URL-validation errors and a per-user/tenant retry rate limit. The first set passed in run #305; the new retry-rate-limit test awaits latest-head CI.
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

- Implement PostgreSQL persistence and reviewed migrations; test transaction semantics and tenant isolation.
- Implement private object storage for CVs and generated documents, with authorized upload/download/delete and retention.
- Move queue execution out of the API process to durable, independently scalable workers; define retry limits, leases, dead-letter handling, idempotency and recovery.
- Add distributed tenant-aware quotas, concurrency fairness and provider cost controls.
- Configure encrypted off-instance backups and prove restore against agreed RPO/RTO.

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

1. **Close IA-1:** inspect current branch, finish acceptance evidence, resolve PR #5 review and merge.
2. **Deliver IA-2 extension:** build Chrome Manifest V3 using the same intake/session pipeline; implement least-privilege active-tab access, user confirmation, bounded snapshot and secure short-lived handoff.
3. **Complete IA-3/IA-4:** connect existing matching/materials and execution services; preserve truthful claim provenance and human approval.
4. **Authorize one live job source:** prove live discovery end-to-end before adding more sources or collectors.
5. **Verify real external services:** email provider and ClamAV.
6. **Build production foundations:** PostgreSQL, private object storage, independent workers, backups and observability.
7. **Certify release:** security, privacy, accessibility, load/soak, recovery, deployment and rollback.

This order is a recommended dependency path, not a claim that all tasks are independent. Revisit it if a documented dependency or risk changes.

## 7. Architecture and product guardrails

- Keep the current modular monolith with feature modules, DDD boundaries and ports/adapters. Do not split into microservices without measured need.
- Reuse existing identity, tenancy, profile, CV, job, application, matching, material and execution records. Avoid duplicate lifecycle models.
- Use PostgreSQL for multi-instance production; SQLite remains a local/single-node development adapter.
- Design for tenant isolation, bounded resource use, idempotency, observability and independently scalable workers.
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
| `docs/operations/production-runbook.md` / `docs/operations/postgres-migration-plan.md` | Operational release procedures and database migration plan. |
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

**Next action:** Review and merge PR #5, then implement IA-2 on top of the accepted IA-1 base. The extension is a second entry point into the same intake API/application service and session/outbox lifecycle; it must not create a second backend or duplicate application records.

The next contributor/agent must:
1. Read `docs/index.md`, this file, `memory.md`, `PHASES.md`, the Instant Apply phase plan, API contract and security documents.
2. Inspect the latest PR #5 head and CI runs; do not assume the historical run #199 covers later commits.
3. Run the repository's current required scripts using Node 24 and 26.
4. Complete the browser and network-adapter acceptance checks; record exact evidence.
5. Update this status snapshot and append to `memory.md` only after verification.
6. Keep PR #5 draft until the acceptance criteria are met and reviewed.


## 2026-11-26 — Staging probe source review

- The committed staging configuration contains three candidate pages: OpenAI/Ashby (disabled after terms review), PolicyMe/Lever (enabled for a narrow public-posting metadata probe), and Entefy/Lever (enabled with metadata-only/no-retention limits).
- The staging workflow loads `scripts/staging-job-probes.json` by default; `JOBPILOT_STAGING_PROBE_URLS` remains an override.
- The OpenAI probe is not requested because OpenAI's Terms of Use prohibit automatic/programmatic extraction from OpenAI services.
- No live staging workflow run has yet been performed after seeding. Treat the active probes as configured, not as live-verified.

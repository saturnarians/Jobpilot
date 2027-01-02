# JobPilot Project Memory

Last updated: 2026-11-27 (M4.3 separate-process worker implementation in progress)

## 2026-11-27 — URL-driven Job Preparation M1–M3 implementation

- **Branch:** `feat/job-preparation-m1-m3`, based on M0 audit PR #12 head `fe055450d2ba3b642bf53fec4e668a06fed960cf`; base main commit was `ee0ecd8ff5a045b8ced04d035f65072b6fc829a9`.
- **M1 decisions:** selected the Shared Fact Library model. Candidate profiles select shared facts and private CV metadata. Profile-specific presentation overrides remain separate from canonical facts and require candidate confirmation. Every URL-driven preparation session explicitly selects a profile and pins an immutable profile/version snapshot. Generation is disabled by default; enabling it does not auto-generate. A session-specific consent allowlists material types, expiry and count. Employer submission remains manual.
- **M1 docs added:** `docs/features/job-preparation/architecture.md`, `domain-model.md`, `generation-policy.md`, `api-contract.md`, `database-migration-plan.md`, and `test-matrix.md`. `docs/index.md`, `docs/PRD.md`, `docs/api_contract.md`, `docs/PROJECT_STATUS.md`, and `docs/instant-apply.md` updated to route agents and distinguish current branch implementation from production readiness.
- **M2 code added:** migration `012_candidate_profiles_and_generation.sql`; `packages/candidate-profiles/src/candidate-profile-service.ts`; guarded migration execution in `SqliteStore`; candidate-profile CRUD, profile selection, immutable session snapshots, generation preference/consent, per-material allowlist/budget checks and generated-material provenance fields in the API.
- Existing profile facts and CV bytes are not duplicated. Existing sessions are not assigned a default profile. Fact edits refresh profile versions, but previously selected session snapshots remain unchanged. Re-selecting a profile clears requirement answers and revokes per-job generation consent.
- **M3 code added:** `/prepare?url=` instant-preparation alias; profile selection, profile creation, shared-fact/CV association, profile presentation, matching, evidence, generation-consent and review controls in the existing session page; Manifest V3 Chrome side panel reuses the existing PKCE/capture client rather than forking auth.
- **Tests added/updated:** `tests/candidate-profiles.test.ts`, `tests/extension-sidepanel.test.ts`, and `tests/api.integration.test.ts` for profile selection, snapshot immutability, generation gates and side-panel wiring.
- Employer handoff rejects a material if its profile ID/version differs from the currently selected session snapshot; the candidate must regenerate and review materials after changing profiles.
- CV documents are attached as private metadata only; the current deterministic tailored-CV generator does not parse CV bytes, so no source CV is falsely attributed to generated content.
- Material persistence rechecks generation preference, active consent, profile version, material allowlist and count inside the same SQLite write transaction; this prevents concurrent requests from exceeding the per-job material count. Idempotency-key deduplication for repeated generation requests remains a follow-up.
- **Verification status:** PR CI run #45948590147 passed on Node 24 and 26, including all automated tests, TypeScript checks, project checks and Chromium browser E2E. Manual Chrome side-panel smoke testing remains pending. No PostgreSQL adapter or 10k requests/minute capacity claim is made.
- **Known scope boundary:** M1–M3 covers URL-driven Instant Apply preparation. Existing feed-job material generation has not yet been migrated to the explicit profile/generation-consent workflow; the API contract calls this out. Production readiness items in `Stack And APIs Planning.txt` remain separate.

## 2026-11-26 — Node.js runtime support policy

- Adopted Node.js 24 and 26 as supported runtime lines; Node.js 22 is no longer supported by the package engine policy.
- Updated `package.json` engine requirement to `node >=24.0.0`.
- Updated GitHub Actions CI to run the test, typecheck and project-check jobs on both Node.js 24 and 26 (matrix; fail-fast disabled).
- Updated README requirements and `docs/index.md` agent runtime baseline.
- **Verified:** GitHub Actions CI run #199 (`45809702196`) passed on both Node 24 and Node 26. Both matrix legs completed frozen dependency installation (including `better-sqlite3`), all Node/Python tests, TypeScript checks and project structure checks successfully.


## 2026-11-26 — Instant Apply IA-1 URL launcher implementation

- **Branch:** `feat/instant-apply-url-launcher`; changes are not merged to `main`.
- Added `/login`, `/launch` (supports `?url=` prefill), and `/instant-apply/sessions/:sessionId` review page shells served by the existing API. The login page signs in existing verified accounts; account registration UI is not part of this slice.
- Added authenticated tenant-scoped `POST /api/v1/instant-apply/intakes`, `GET /api/v1/instant-apply/sessions/:sessionId`, and owner-scoped retry/cancel routes. Intake requires `Idempotency-Key` and explicit `processJobPage: true` consent with policy version `1`; consent timestamp/version are persisted.
- Added migration `005_instant_apply_intake.sql` for session, idempotency and durable outbox tables. The SQLite outbox is single-node and executed by the API process; pending work is resumed at startup. It is not a horizontally scalable production queue.
- Added URL policy and HTTPS retrieval: HTTPS/443 only, no embedded credentials or IP-literal/local hostnames, public IPv4 DNS checks, connection-time address pinning, redirect revalidation, 1 MB response bound, 8-second timeout and three-redirect limit.
- Added schema.org `JobPosting` JSON-LD extraction with HTML metadata fallback; raw HTML is not persisted. Added a review page that renders extracted fields as text.
- Added `tests/instant-apply.test.ts` for rejected URL classes, JSON-LD extraction, persisted queue processing, idempotency and owner/tenant isolation. Added these files to the project structure check.
- **Verification pending:** no local test/typecheck run was possible through the GitHub connector. Trigger and inspect GitHub Actions before treating this slice as verified. DNS rebinding/redirect behavior against the real network adapter, API HTTP integration, process-restart recovery and UI browser testing still require evidence.
- **Not included:** Chrome extension (IA-2), extension snapshot intake, PostgreSQL, a separate worker/queue, browser-rendered extraction, matching/material orchestration or ATS execution. Do not mark IA-1 phase exit complete until all acceptance criteria pass.

## Prior project history


## 2026-11-20 — Platform PRD and execution preference/consent implementation

- Replaced the misleading platform-level `docs/PRD.md` with the canonical JobPilot product requirements document.
- Preserved the former Launch Readiness Registry PRD at `docs/internal/readiness/PRD.md`; readiness-specific architecture/schema/database docs remain explicitly scoped.
- Added migration `004_execution_preferences_and_consents.sql` for tenant/user-scoped execution preferences and consent records.
- Added `packages/execution/src/execution-settings.ts` with default APPROVAL_REQUIRED preference, validated mode updates, scoped DRAFT/AUTOFILL/SUBMIT consent, bounded expiry, listing and revocation.
- Added authenticated API routes for preference GET/PATCH and consent GET/POST/revoke. Ownership derives from the authenticated session; routes are rate-limited.
- Added `tests/execution-settings.test.ts` for default/persistence, tenant isolation, revocation and invalid/expired consent.
- Updated API contract and execution schema to distinguish implemented preference/consent persistence from unimplemented execution orchestration.
- **Verification (GitHub Actions run 44753918291): PASS** — 36 Node tests, 24 Python collector tests, strict TypeScript check, and project structure check (40 required files). CI used the explicit node:sqlite development/test fallback; this does not verify the native better-sqlite3 production driver. API integration coverage specifically exercising the new execution-preference/consent HTTP routes, cookie auth, CSRF and tenant isolation remains outstanding.
- **Safety limitation:** persisted AUTONOMOUS is only a user preference. No execution policy consumes it; no ATS adapter, form fill or submission capability is enabled.

## 2026-11-20 — Hybrid execution decision and documentation update

- **Accepted decision:** Model C — Hybrid, human-supervised autonomy. Intended modes: `MANUAL`, `APPROVAL_REQUIRED` (intended product default), and bounded `AUTONOMOUS`.
- Added `docs/adr/0001-hybrid-human-supervised-execution.md` (ADR-0001), `docs/product/execution-modes.md`, `docs/product/execution-schema.md`, and `docs/architecture/system-architecture.md`.
- Updated `docs/index.md`, `docs/api_contract.md`, and `docs/automation-safety.md` to route agents to the new decision and distinguish proposed contracts from implemented behavior.
- **No runtime code, database migration, API endpoint, settings UI, or ATS adapter was changed.** Existing `manual-web` remains `USER_GUIDED_ONLY` and `supportsSubmit: false`; automatic submission is not enabled.
- Documentation review found a source-of-truth mismatch: `docs/PRD.md`, `docs/architecture.md`, `docs/schema.md`, and `docs/DB.md` describe the internal Launch Readiness Registry rather than the overall JobPilot platform. `docs/index.md` now explicitly warns agents and points to the new platform architecture overview. A canonical overall JobPilot PRD and platform-wide schema/database documentation remain outstanding.
- Changes are being prepared on branch `docs/hybrid-execution-model-c`; not merged to `main`. Documentation writes are committed individually by the GitHub contents API. No tests were run because this change is documentation-only; no CI result is claimed.


## Continuation update — Docker demo environment

- GitHub branch `feat/docker-demo-workflows` adds a local Docker Compose stack, email webhook contract mock, idempotent synthetic job seeder, and local development instructions. The synthetic source is disabled and no external job source is contacted by the seed script.
- Added `tests/collector/test_demo_seed.py` and package scripts for Docker startup/demo seeding. These files have been committed to the feature branch; full CI/runtime verification has not yet been performed in this environment.
- Docker is a local development/test profile, not a production deployment. Production still requires real email delivery, ClamAV, durable production database/storage, authorized source integrations, security review, and deployment verification.

## Current position at a glance

- **Repository:** `saturnarians/Jobpilot` on GitHub; `main` and feature branches are pushed and GitHub Actions CI runs on push/PR. Working branch `docs/instant-apply-blueprint` (PR #4).

- **Phase 0:** Complete for local development; foundation, lifecycle state machine, API health, project checks, and tests exist.
- **Phase 1:** Implementation complete; tests pass on the supported `better-sqlite3` driver. Production verification is still blocked by live email/ClamAV/provider checks.
- **Phase 2:** Core collector, job APIs, retention/freshness handling, and source health visibility implemented. **Phase exit remains blocked** because no real source has approved terms for JobPilot's exact listing/sign-up model. No third-party source is enabled.
- **Phase 3:** Deterministic explainable matching and provenance-aware draft generation implemented, persisted, and covered by tests. This is a baseline, not an LLM/recruiter-quality claim.
- **Phase 4:** Safe user-guided preparation flow implemented with explicit consent and audit event. No ATS adapter can automatically fill or submit an application.
- **Phase 5:** Operational runbook, PostgreSQL migration plan, local backup/restore check, and smoke-load script added. **Production release gate remains blocked.**
- **Package manager:** pnpm 10.18.3; `pnpm-lock.yaml` is committed and CI installs with `--frozen-lockfile`. `better-sqlite3` (12.11.1) must stay listed under `onlyBuiltDependencies` in `pnpm-workspace.yaml`, otherwise pnpm skips its native build and every persistence test fails with "Could not locate the bindings file".
- **Runtime:** Node.js >=22.6.0 is required (`--experimental-strip-types`); CI uses 22.16.0. Node 20 fails immediately with `bad option: --experimental-strip-types`. Python 3.13 in CI. TypeScript 5.9.3 and `@types/node` 22.20.6 come from the lockfile.
- **Product constraints:** Nigeria + global remote jobs; $0-first where practical; safe, user-controlled application assistance; no stealth, CAPTCHA bypass, private ATS endpoint reverse engineering, or blind submission retry.

## Implemented features

### Identity, tenant isolation, profile and CV (Phase 1)
- Email/password registration with normalized email and salted `scrypt` hashes.
- Required email verification; high-entropy one-time tokens hashed at rest and expired after one hour.
- Password-reset flow with generic public response and revocation of active sessions.
- Opaque session tokens stored as hashes; HttpOnly, SameSite=Strict cookies; Secure in production; renewal/logout.
- Database-backed rate limits for auth flows and CSRF Origin validation for cookie-authenticated mutations.
- User/tenant-scoped profile facts, CV metadata/storage, applications, and idempotency records.
- CV upload limited to 5 MiB; PDF/DOCX signature/container checks, private storage, random storage keys, and fail-closed ClamAV requirement in production.
- `better-sqlite3` is the supported production driver; Node built-in `node:sqlite` is a local test fallback only. Production refuses the fallback.

### Job discovery and source operations (Phase 2)
- Python HTTPX JSON-feed collector; disabled by default.
- Source policy includes permission basis, terms URL/review date, attribution, exact hostname allowlist, quotas, retention, max response/record counts, timeout, and minimum request interval.
- HTTPS enforced except explicit loopback fixture tests; redirects refused; bounded response and retry budget; 401/403 disables a source; 429 cooldown honors `Retry-After`; ETag/Last-Modified conditional requests supported.
- Normalization, safe URL/date validation, deduplication by source + external ID, content hashes, first/last seen timestamps, and collection run audit.
- Jobs API supports query/location/work-mode filtering, bounded pagination, detail and source attribution. Saved jobs are tenant-scoped.
- Stale listings are deactivated when unseen beyond the configured source retention window after a successful full fetch.
- `GET /api/v1/admin/job-sources/health` requires a signed-in account and the `x-admin-token` matching `JOBPILOT_ADMIN_TOKEN`.
- Official Remotive API/site terms were reviewed; it was deliberately **not activated** because the terms restrict sign-up-gated listing display and automated extraction without written permission. See `docs/operations/source-review-remotive.md`. No API call was sent and no written permission was obtained.
- Crawl4AI, Scrapling, and CloakBrowser are not installed or integrated. No need to add browser automation until a specifically approved source requires it; CloakBrowser is not used for access-control evasion.

### Matching and application materials (Phase 3)
- `packages/matching/src/matching.ts` implements deterministic, explainable matching using explicit profile facts and preferences only.
- Match results include score band, matched/missing preferred terms, and reasons. Scores are advisory; no protected attributes are inferred.
- Cover-letter drafts use job metadata and explicit profile facts; claims preserve source and verified status. Missing facts trigger warnings rather than invented qualifications.
- `generated_materials` persistence supports `NEEDS_USER_REVIEW`, `APPROVED`, and `REJECTED` statuses with owner/tenant scoping.
- API: `POST /api/v1/jobs/:id/match`, `POST /api/v1/jobs/:id/draft-materials`, `GET /api/v1/materials`, `PATCH /api/v1/materials/:id/review`.

### Authorized application assistance (Phase 4)
- `packages/automation/src/adapter-registry.ts` defines adapter states and only registers `manual-web` as `USER_GUIDED_ONLY`; `supportsSubmit` is false.
- Preparation requires explicit `consent: true`, creates/reuses a scoped application idempotently, and records `APPLICATION_PREPARED` in `application_events`.
- `POST /api/v1/jobs/:id/prepare` returns an employer URL for the user to open themselves. It does not fill or submit forms.
- Consent validation helper scopes consent to a user/job/scope and expires it after 30 minutes.
- Unknown submission outcomes map to `SUBMISSION_UNKNOWN`; tests prohibit blind retries.
- No ATS-specific automated fill/submit adapter has permission or end-to-end success signals verified, so none is enabled.

### Operations and production readiness (Phase 5)
- `docs/operations/production-runbook.md` records required secrets, production gates, incident response, and local backup drill limitations.
- `docs/operations/postgres-migration-plan.md` records the migration approach; it is a plan, **not** a working PostgreSQL adapter.
- `scripts/backup-restore-check.mjs` makes a local SQLite snapshot using `VACUUM INTO`, checks integrity, copies it to a temporary restore target, and verifies that copy.
- `scripts/load-smoke.mjs` runs configurable concurrent HTTP smoke requests and reports percentiles/throughput. It explicitly does not claim SLOs or load-test certification.
- No public production deployment is approved. Current SQLite and local CV storage are single-node only.

## Verification evidence (2026-10 baseline; see the 2026-11-25 entry below for the latest run)

- **Node tests:** PASS — 28 passed, 0 failed using `node --experimental-strip-types --test`.
- **Python collector tests:** PASS — 10 passed, 0 failed using `PYTHONPATH=services/collector python3 -m unittest discover -s tests/collector -v`.
- **Strict TypeScript check:** PASS using the globally installed compiler and available Node type declarations:
  `tsc --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck --allowImportingTsExtensions --typeRoots /opt/nvm/versions/node/v22.16.0/lib/node_modules/ts-node/node_modules/@types`
- **Project structure check:** PASS — 37 required project files.
- **Python compile check:** PASS — `python3 -m compileall -q services/collector tests/collector`.
- **Whitespace/conflict check:** PASS — `git diff --check`.
- **HTTP integration:** PASS — account registration/verification/login, CSRF rejection, profile facts, job search/detail/save/status, explicit consent enforcement, preparation audit event, match scoring, draft materials/review, application idempotency, cross-user/tenant isolation, CV upload/list, session renewal/logout.
- **Collector fixtures:** PASS — source policy validation, record normalization/deduplication, invalid URL/date rejection, 403 disablement, 429 cooldown, ETag/304, bounded transient retry, stale-job deactivation.
- **Local load smoke:** PASS — 50 `/health` requests, concurrency 5, 0 failures, all HTTP 200. Measured on local sandbox only; this is not an SLO or capacity guarantee.
- **Local backup/restore drill:** PASS — test SQLite database snapshot created, SQLite integrity checks passed for source/backup/restored copy; 16 tables observed. Does not prove remote durability, encryption, production RPO/RTO, PostgreSQL, or object-storage recovery.

## Unresolved gates — do not mark production-ready

1. ~~Package install/lockfile~~ — closed 2026-11-25: lockfile committed, clean `pnpm install --frozen-lockfile` + all gates pass locally on Node 22.16.0. GitHub Actions green (run 45592161201).
2. ~~Supported SQLite driver~~ — closed 2026-11-25: tests run against the built native `better-sqlite3` binding.
3. **Live email provider:** verify delivery, retry semantics, domain authentication, suppression, monitoring, and error behavior.
4. **Live ClamAV:** test maintained signatures with known clean/infected fixtures and verify production fail-closed behavior.
5. **Production cookie/CSRF smoke:** verify Secure cookie, `APP_ORIGIN`, reverse proxy behavior, renewal/logout, and production startup with the supported driver.
6. **Real permitted source:** obtain written permission for a source whose terms allow JobPilot's exact use; record attribution, listing display model, caching/retention, quotas, and commercial use; test the live schema. Do not turn on a source before approval.
7. **Production persistence/storage:** implement and test PostgreSQL adapter/migrations, durable worker/queue, private object storage, and distributed rate limits before multi-instance deployment.
8. **Production backup/restore:** test provider-managed DB and object storage backups, encryption/access policy, retention, RPO/RTO, and rollback.
9. **Security and quality:** dependency/license scan, external security review, accessibility review, data deletion/export and retention verification, and representative load/failure tests.
10. **Release governance:** define evidence-based SLOs and complete a human launch review. No launch authorization or SLO claim exists yet.

## Next actions

1. Start IA-0 contract reconciliation (CI is green as of 2026-11-25).
2. Obtain written permission for an appropriate job data source; only then configure the source policy and run live-schema checks.
3. Choose the target PostgreSQL/object-storage providers after reviewing commercial terms, quotas, backups, regions, egress, and data residency; implement adapters and migration tests.
4. Run real email and ClamAV integrations, production-mode startup checks, provider backup/restore, security/accessibility reviews, and realistic load tests.
5. Update this file and `PHASES.md` only when evidence exists for each gate.

## Important working-tree/repository note

This work is being continued in `/mnt/data/jobpilot-git-work`, cloned from the existing local Git bundle and updated with the follow-up fixes. The GitHub remote has not been updated by this work. Any downloadable ZIP/TAR/Git bundle should be regenerated after the final local commit; do not claim a remote push unless GitHub confirms it.

## Follow-up verification and fixes (2026-10-14)

- Recovered the complete source snapshot from `jobpilot-repository.zip` into `/mnt/data/jobpilot-live/jobpilot` for this continuation. The extracted snapshot did not contain `.git`; create a new local Git history after validation rather than claiming it is the original repository history.
- Added `GET /ready`, which executes `SELECT 1` and returns 503 if the database check fails. `GET /health` remains a liveness endpoint.
- API listen address now uses `HOST`; defaults to `127.0.0.1` outside production and `0.0.0.0` in production so a container/reverse-proxy can reach it. Production still requires a hardened reverse proxy/network boundary.
- Email webhook now has a 5-second timeout, at most one retry for network errors or 5xx, no retries for ordinary 4xx responses, and a stable SHA-256 idempotency key per token/purpose. A local integration fixture responds 503 then 202 and asserts the same idempotency key is reused. This is contract-level verification only; the provider must honor idempotency keys to prevent duplicate delivery.
- Added `.github/workflows/ci.yml` to run Node tests, Python collector tests, TypeScript checks, and project-structure checks on GitHub Actions. Because this sandbox cannot resolve `registry.npmjs.org`, the workflow currently bootstraps dependencies with `pnpm install --no-frozen-lockfile`; it must be changed to `--frozen-lockfile` once a valid lockfile is generated in a network-enabled environment. CI has not yet run on GitHub.
- Added `SECURITY.md` with reporting guidance and explicit non-production warning.
- Network recheck on 2026-10-14: `getent hosts registry.npmjs.org` returned no address and `curl -I --max-time 8 https://registry.npmjs.org/pnpm` failed with `Could not resolve host`. `pnpm`, Docker/Podman, `clamscan`, and `psql` are unavailable in this sandbox. Therefore a valid lockfile, native `better-sqlite3` test, container build, real ClamAV scan, and live PostgreSQL test cannot be completed here.
- Do not mark Phase 5 complete. PostgreSQL/private object storage adapters, durable queue, distributed rate limiting, provider backup/restore, real integrations, and external review are still real implementation/release work—not documentation-only tasks.
- **Follow-up local smoke run (2026-10-14):** API started on `127.0.0.1:3317`; `/ready` returned 200. `scripts/load-smoke.mjs` completed 50 `/health` requests at concurrency 5 with 0 failures and all HTTP 200; observed local p50 3.02 ms, p95 19.05 ms, p99 36.48 ms, approximately 696 requests/s in this sandbox. This is a tiny local smoke sample, not production capacity evidence.
- **Backup drill rerun (2026-10-14):** generated a temporary SQLite DB from all three migrations (16 tables), created a backup, and verified source/backup/restored-copy integrity. PASS for local SQLite only.
- **Latest tests after follow-up fixes:** Node 28/28 passed; Python collector 10/10 passed; strict TypeScript check passed; project structure check passed; Python compileall passed; local API readiness + smoke load passed; local SQLite backup/restore passed. GitHub Actions workflow was authored but cannot be executed against the user's remote repository from this local sandbox.


## 2026-10-14 application-confirmation preference update

- [x] Added shared application setting contract in `packages/automation/src/application-settings.ts`; `requireApplicationConfirmation` defaults to `true`.
- [x] Added `scripts/jobpilot-cli.mjs` and `pnpm jobpilot` commands to get/set `require-application-confirmation` and the inverse `auto-submit` preference.
- [x] CLI settings persist to git-ignored `.jobpilot/settings.json` with restrictive file permissions; `JOBPILOT_REQUIRE_APPLICATION_CONFIRMATION` takes precedence.
- [x] Added a fail-closed `canSubmitAutomatically` gate requiring confirmation preference opt-out, a `SUPPORTED` adapter with submission capability, verified source authorization, explicit user authorization, verified required fields, no challenge, and no platform-required confirmation.
- [x] Added tests for default-on confirmation, precedence, boolean parsing, every safety gate, and the current `manual-web` adapter remaining unable to submit automatically.
- [ ] Persist application mode as a user-scoped setting through the authenticated API/database when the settings UI is implemented. The current CLI file is local developer configuration, not a per-user cloud preference.
- [ ] No ATS adapter is currently authorized/verified for automatic submission; `auto-submit=true` is only a preference and does not make submission available.


## GitHub publication attempt (2026-10-14)

- Verified GitHub connector access to private repository `saturnarians/Jobpilot`; repository metadata reports push permission and default branch `main`. GitHub reported repository size `0` (empty repository) at the time of check.
- Prepared source snapshot from `/mnt/data/jobpilot-updated-confirmation-cli.zip`; reviewed tracked file list and scanned source text for common token/private-key patterns. No matches were found. This is a basic scan, not a full secret audit.
- Corrected `.gitignore` so nested example environment files such as `services/collector/.env.adapters.example` are not accidentally excluded. Real `.env` files remain ignored.
- Local verification: `node --experimental-strip-types --test` PASS (33/33); Python collector suite PASS (24/24); `node scripts/check-project.mjs` PASS (40 required files). `tsc --noEmit` BLOCKED because `@types/node` is not installed in this environment.
- Attempted direct GitHub network access from the shell; it failed because `github.com` could not be resolved. The GitHub connector is available for API operations, but this environment has no direct bridge to stream the complete local source tree into a Git commit through that connector. Therefore **no remote commit or push was performed**. Created local source commit `6661619` as a transfer fallback; the commit is not on GitHub. Do not claim publication until the remote branch and commit are verified.
- Remaining publication step: use a network-enabled environment with GitHub credentials/connector file-upload support to publish the actual source tree (not only a ZIP), then verify `main` contains the expected files and CI results.


## Adopted product strategy (2026-10-25)

- **Automation:** Trusted automation for pre-authorized supported portals, only when strict safety/provider-permission gates pass. User preference alone does not authorize execution.
- **Initial market:** Nigeria-first plus global remote roles when candidate eligibility is established.
- **North-star metric:** Interviews earned per 100 applications; report numerator/denominator, cohort maturity, and outcome-capture rate. Supporting guardrails include fit, confirmed-submission integrity, unknown outcomes, duplicate/unauthorized actions, account restrictions, and privacy incidents.
- **Strategy documents drafted on branch `docs/trusted-automation-product-strategy`:** `docs/product-strategy.md`, `docs/marketing-strategy.md`, with README, `docs/index.md`, `docs/automation-safety.md`, and `PHASES.md` alignment. Not merged at time of this note; verify CI and review the PR before treating these changes as merged/current main.
- **Implementation truth remains unchanged:** current `manual-web` is `USER_GUIDED_ONLY` and `supportsSubmit: false`; no automatic-submission adapter is enabled. Current source activation is opt-in and no third-party source should be enabled without a documented permission review. Product strategy must not be marketed as already shipped functionality.
- **Next engineering priorities:** verify CI and clean dependency install; instrument application/interview outcome events; review and enable one permitted real source; choose one portal with a documented authorized integration; implement scoped authorization and adapter gates; only then consider a limited opt-in auto-submit pilot. Production remains blocked on provider verification, managed database/storage, real email and malware scanning, security review, and deployment evidence.

## 2026-10-25 interview-outcome integration decision

- User selected **both Gmail and Outlook** with separate provider adapters behind a provider-neutral interface.
- User selected **automatic recording for high-confidence outcomes**, with correction controls. Medium/low-confidence or ambiguous messages must remain review suggestions.
- Architecture plan: keep this inside the modular monolith; reuse current application tracking and persistence abstractions; do not add a new service, database, queue, or calendar integration without measured need.
- Planned phases: (A) domain contract/persistence/idempotency; (B) Gmail + Microsoft Graph adapters with least-privilege OAuth; (C) versioned confidence policy and matching; (D) corrections/audit/metric recalculation; (E) controlled opt-in rollout.
- Privacy/safety constraints: no full email body retention by default; tokens server-side and encrypted at rest; provider disconnect/revocation and data deletion; strict user/tenant isolation; manual fallback; application submission remains distinct from interview outcomes.
- Documentation plan recorded in docs/architecture.md, docs/api_contract.md, and PHASES.md on branch docs/trusted-automation-product-strategy.
- **Implementation status:** design/docs only. Gmail/Outlook OAuth, provider adapters, outcome classifier, persistence changes, correction UI, and real-provider end-to-end tests have not been implemented or verified.

## 2026-10-26 outcome tracking foundation

- Added outcome domain contracts for provider, event types/statuses, confidence threshold, detection inputs, and correction inputs.
- Added SQLite migration `004_application_outcomes.sql` for outcome events and append-only audit records, with owner/application indexes and uniqueness for provider message + classifier version per user/tenant.
- Added `OutcomeService` with high-confidence automatic recording (threshold 0.90), suggestions for lower-confidence or ambiguous detections, idempotent processing, user/tenant ownership checks, correction/relink, dismissal, soft deletion, and audit writes.
- Applied the new migration from `SqliteStore`.
- Added authenticated API routes to list, correct, dismiss, and soft-delete outcome events. Detection ingestion is deliberately not exposed as a public route; future trusted provider adapters must call the service server-side.
- Added service tests for confidence handling, idempotency, owner/tenant isolation, corrections/relinking, audit events, and invalid input. These tests have been committed but have **not yet been executed in this GitHub-only workflow**.
- **Still not implemented:** Gmail/Outlook OAuth, mailbox provider adapters, synchronization, message classifier, LLM provider, production PostgreSQL adapter, frontend correction UI, and live-provider verification.
- **LLM finding:** current `packages/matching/src/matching.ts` uses deterministic matching and template-based draft generation; no active LLM provider/model was found in the inspected package or environment template. See `docs/llm-strategy.md` for proposed optional integration and cost/privacy guardrails.

## 2026-10-26 follow-up: CI findings and LLM cost plan

- GitHub Actions exposed two blockers after the outcome-service changes: Node 22's built-in TypeScript stripping rejects TypeScript constructor parameter properties, and the native `better-sqlite3` binding was missing in CI.
- Fixed the outcome service constructor to use an explicit class field and allowlisted `better-sqlite3` in `pnpm-workspace.yaml` so pnpm can run its native build script. A new workflow run was queued; these fixes are **not verified green yet**.
- Added `docs/llm-strategy.md`: no provider/model is currently active; recommends deterministic-first behavior and describes Gemini 3.1 Flash-Lite as a candidate, not an adopted/live integration. Cost estimates use the official paid Standard rates and exclude infrastructure/taxes/retries. Do not send sensitive CV/mailbox data to a free tier until data-use terms are reviewed.
- Outcome integration API tests were added to the integration suite, including owner/tenant isolation, correction, and dismissal visibility. Wait for CI to finish before treating them as passing.


## 2026-11-21 Instant Apply design handoff

- **Status:** Documentation/design only. No Instant Apply runtime code, route, extension, extraction worker, migration or ATS integration was implemented by this change.
- **Product decisions:** both URL launcher and browser extension; hybrid execution with guided mode as default; modular monolith architecture.
- **Architecture:** keep the current modular monolith and reuse identity/tenancy, jobs, matching, applications, generated materials, review, consent and execution records. New orchestration/extraction modules are proposed only where current packages do not already own the responsibility.
- **New documentation:** `docs/instant-apply.md`, `docs/instant-apply-security.md`, and `docs/phases/instant-apply.md` define the feature and evidence gates.
- **Updated contracts:** architecture, API contract, schema, DB and agent index now link to the proposed design. All new endpoints/data additions are explicitly marked proposed, not implemented.
- **Important reuse rule:** existing `generated_materials`, `applications`, `application_events`, and the proposed `execution_attempts`/`execution_events` model must be inspected and reused. Do not create duplicate materials or execution tables.
- **Security requirements:** SSRF/DNS rebinding/redirect controls, isolated extraction, least-privilege Manifest V3 extension, short-lived extension authentication, prompt-injection handling, tenant isolation, granular consent, bounded queue/AI usage and no blind submission retry.
- **Capacity:** 10,000 API requests/minute remains a target requiring representative production-like load/soak evidence; no capacity claim is made.
- **Existing blockers remain:** frozen pnpm lockfile/CI and native `better-sqlite3`, approved live job source, real email/ClamAV, PostgreSQL, private object storage, backup/recovery, production deployment, security/accessibility review and load validation. See the uploaded Stack And APIs Planning checklist and the existing release sections above.
- **Verification:** documentation-only GitHub changes. No application tests were run because no runtime code changed. Remote branch/PR/CI status must be checked after publication.
- **Next action:** implement IA-0 only after inspecting the latest repository and resolving the existing reproducible-install/CI blocker. Then implement IA-1 as the smallest vertical slice with URL policy, durable intake/idempotency, session status and SSRF tests.


## 2026-11-23 CI gate and caching update

- **Branch:** `docs/instant-apply-blueprint` (PR #4).
- **Workflow:** `.github/workflows/ci.yml` now has distinct `Run all tests`, `Run TypeScript checks`, and `Run project checks` steps. A failing step stops later steps, so the failure is attributed to the correct gate.
- **Runtime/toolchain:** Node.js is pinned to 22.16.0, satisfying the declared `>=22.6.0` engine. pnpm remains pinned to the repository's `packageManager` value, 10.18.3.
- **Caching:** pnpm's store is cached using `actions/cache`; its temporary key hashes `package.json` because the lockfile does not exist yet. Python pip caching is enabled and keyed from `services/collector/requirements.txt`.
- **Scripts:** `pnpm test:all` now runs Node and Python collector tests. TypeScript checking is exposed through the existing `pnpm typecheck` script and runs as its own CI step. `pnpm check` remains a separate repository validation gate.
- **Python setup:** `actions/setup-python` provides Python 3.13. No redundant `sudo apt-get install python3` command was present in the inspected workflow.
- **Lockfile blocker:** `pnpm-lock.yaml` is still absent. CI deliberately retains `pnpm install --no-frozen-lockfile`; changing to `--frozen-lockfile` before committing a generated lockfile would make CI fail. Do not hand-write a lockfile. Generate it with pnpm in a network-enabled environment, commit it, change the pnpm cache key to hash the lockfile, and then switch CI to `pnpm install --frozen-lockfile`.
- **Verification:** GitHub file updates were committed through the connected repository integration. No GitHub Actions run or local test execution was performed as part of these remote file edits. Verify the PR workflow after the branch update; clean install, lockfile generation and supported native `better-sqlite3` validation remain open.
- **Next action:** Generate and commit `pnpm-lock.yaml` from the declared pnpm 10.18.3 toolchain in a network-enabled environment, then enable frozen installs and verify the full CI run.


## 2026-11-25 CI repair (verified)

- **Root causes of the red CI runs** (checked in GitHub Actions logs): run 45258554398 on this branch failed with `Could not locate the bindings file` because `better-sqlite3`'s install script was not allowed to run; run 45254666783 on `main` failed `pnpm typecheck` with TS2769 at `tests/api.integration.test.ts:52` (`Buffer<ArrayBufferLike>` is not a valid fetch `BodyInit` under current `@types/node`).
- **Fixes:** committed `pnpm-lock.yaml` (pnpm 10.18.3, lockfile v9); CI now runs `pnpm install --frozen-lockfile` and keys the pnpm cache on `hashFiles('pnpm-lock.yaml')`; `pnpm-workspace.yaml` uses `onlyBuiltDependencies: [better-sqlite3]`; the integration test wraps the Buffer body in `new Uint8Array(...)`.
- **Merged `origin/main`** (which had added `onlyBuiltDependencies` plus apt `build-essential` and `pnpm rebuild better-sqlite3` CI steps). Kept this branch's workflow without those two extra steps, because a clean frozen install already builds the binding once the install script is allowed.
- **Evidence (local, clean copy without `node_modules`, Node 22.16.0, pnpm 10.18.3):** `pnpm install --frozen-lockfile` OK, native `build/Release/better_sqlite3.node` present; `pnpm test:all` PASS — Node 33/33, Python collector 24/24; `pnpm typecheck` PASS; `pnpm check` PASS (40 required files). Also passed on Node 24.21.0.
- **GitHub Actions:** PASS — push run 45592161201 and PR #4 run 45592171077 both succeeded on 2026-11-25.
- **Local environment note:** this machine's default shell Node is v20 via fnm; use `fnm use 22` (or 24) before running scripts.


## 2026-11-26 — Consolidated project status documentation

- Added `docs/PROJECT_STATUS.md` as the authoritative current status snapshot covering platform phases, Instant Apply IA-0–IA-6, verified CI evidence, blockers, dependencies, release gates and document ownership.
- Linked the status snapshot from `README.md`, `docs/index.md`, `PHASES.md`, `docs/api_contract.md`, `docs/instant-apply.md` and `docs/phases/instant-apply.md`.
- Reconciled stale documentation that still described CI as pending/failing: run #199 passed on Node 24 and Node 26 for commit `eff8e872f2977c7bc5b76a8bdefb9d037073cbe8`. The subsequent memory-only branch head is `fa575e6c6f565a572d5c545cb62ffd2df4deab01`; do not claim run #199 tested that later commit.
- Clarified that structured JobPosting/HTTP extraction is part of IA-1 implementation; IA-2's outstanding scope is the Chrome Manifest V3 extension and browser snapshot intake.
- Preserved the distinction between CI success and IA-1 phase acceptance: PR #5 remains open/draft and unmerged; browser end-to-end review and full acceptance evidence are not yet approved.
- Documentation-only changes; no application code or runtime behavior changed. No new tests were run for this documentation update.
- **Next action:** inspect current PR head and CI, complete IA-1 acceptance evidence, then proceed to IA-2 extension implementation.


## 2026-11-26 — IA-1 current-head CI verification and acceptance review

- **PR:** #5, branch `feat/instant-apply-url-launcher`, base `main`; still open, draft and unmerged at the time of review.
- **Current PR head:** `3e0e0580e8253198d9c7f0dc0f0f00cb5b1d4dc6`.
- **CI evidence:** GitHub Actions run #215 (run ID `45855817822`) completed successfully on that exact head. Both `test (24)` and `test (26)` jobs passed dependency installation, all Node/Python tests, TypeScript checks and project checks.
- **PR review state:** no submitted reviews or inline review threads were returned; GitHub reports mergeable, but that does not establish IA-1 acceptance.
- **Acceptance review:** implementation includes authenticated tenant-scoped intake, consent, idempotency, SQLite transactional outbox, bounded public HTTPS fetch, JSON-LD/metadata extraction, retry/cancel, session review and startup/poll recovery. Existing tests cover URL rejection, fixture-level DNS pinning/rebinding, unsafe redirects, extraction, service idempotency, owner/tenant isolation and expired-lease recovery.
- **Open evidence:** browser end-to-end flow has not been executed/recorded; successful intake/session/retry/cancel and cross-tenant denial need explicit HTTP-level integration coverage; actual HTTPS adapter behavior still needs acceptance testing beyond injected requester fixtures. Therefore IA-1 is implemented but its exit criteria remain unapproved.
- **Documentation corrections prepared:** update README's malformed literal-\\n Instant Apply section and stale sandbox/testing instructions; reconcile current CI evidence and remaining acceptance gaps in the status and IA phase documents.
- **Decision:** keep PR #5 draft; do not begin Chrome extension work until IA-1 acceptance evidence is complete and the PR is reviewed/ready.


## 2026-11-26 — IA-1 documentation cleanup CI verification

- Corrected the README Instant Apply section so Markdown renders as normal paragraphs/lists rather than literal escaped newline sequences; removed stale sandbox statements that contradicted the committed frozen install/native SQLite CI setup.
- Reconciled the PR description with actual verification and explicitly documented the still-open IA-1 acceptance evidence. PR #5 remains draft, open and unmerged.
- GitHub Actions run #222 (run ID `45856497984`) passed on both Node 24 and Node 26 for commit `545eb48997b90a12dfb8ee020112481775880d6e`. Both jobs passed dependency installation, Node/Python tests, TypeScript checks and project checks.
- These follow-up changes were documentation and PR metadata only; they did not change application runtime behavior.
- IA-1 remains unaccepted: browser end-to-end checks, explicit HTTP-level positive-path/owner-isolation evidence, and real HTTPS adapter acceptance beyond injected fixtures are still required. Keep PR #5 draft and do not start IA-2 until those gates are satisfied.


## 2026-11-26 — IA-1 hermetic HTTPS acceptance strategy

- **User decision:** the hermetic local HTTPS integration harness is the mandatory, blocking CI acceptance gate. Real public job-page probes are a separate, small, controlled, non-blocking staging suite to detect schema/markup drift, anti-bot responses, availability and extraction changes.
- Added `TestHttpsTransport` seam to `packages/extraction/src/public-job-fetch.ts`. It only permits loopback `127.0.0.1`, requires `NODE_ENV=test`, and injects local port/CA/short test bounds while retaining the production Node HTTPS client, TLS verification, redirect handling, response streaming and timeout code path. Production defaults remain port 443, the existing byte bound and timeout.
- Added `tests/public-job-fetch.integration.test.ts`: creates an ephemeral local HTTPS server and one-day self-signed test certificate with OpenSSL; tests trusted/untrusted TLS, same-host redirect, unsafe/private redirect, redirect loop, content type, streamed size bound, timeout and JSON-LD extraction. No external DNS or public internet is required.
- Added `pnpm test:network` and a distinct blocking CI step before the full suite on both Node 24 and 26.
- Added `scripts/staging-job-probes.mjs` and `.github/workflows/staging-job-probes.yml`: weekday/manual workflow, sequential one-to-five URL limit, metadata-only reporting, schema/metadata fallback checks, missing title/company and possible anti-bot warning detection. It uses repository variable `JOBPILOT_STAGING_PROBE_URLS`, does not persist page content, does not bypass anti-bot controls, and is marked non-blocking.
- Added `docs/instant-apply-network-acceptance.md` and linked the policy from the agent index, IA phase plan and README.
- **Not yet verified:** these source/workflow changes have not yet run in GitHub Actions or on a local checkout. Do not claim the harness passes until the new CI run completes on Node 24 and 26. The public staging suite has no configured URLs until reviewed probe URLs are added as a repository variable.
- **Still open for IA-1:** browser end-to-end review, HTTP-level success-path/ownership coverage, worker restart/recovery acceptance, and full PR review.
- **Next action:** inspect CI on the latest PR head; fix any TLS harness/type/workflow failures; only then record a passing evidence SHA. Configure a maximum of five reviewed public job-page probes separately.


## 2026-11-26 — IA-1 hermetic HTTPS harness CI verification

- **Initial CI finding:** run #250 (both Node 24 and 26) failed in the hermetic test because Node invoked the injected DNS `lookup` callback in multi-address (`all: true`) mode; the test seam returned the single-address callback shape, causing `ERR_INVALID_IP_ADDRESS`.
- **Fix:** the adapter's loopback-only test transport now supports both Node DNS lookup callback modes. The production path still pins the validated IPv4 address; the test seam remains restricted to `127.0.0.1` and `NODE_ENV=test`.
- **Run #254** (run ID `45858509674`) passed on Node 24 and 26 after the callback fix. This run included the dedicated hermetic HTTPS test, all Node/Python tests, TypeScript and project checks.
- Added an additional hermetic DNS-rebinding test: first resolution is public, second is private, and the test asserts no HTTPS request is made after the private answer.
- **Run #256** (run ID `45858669032`) passed on Node 24 and 26 for exact commit `73785688a27122bd2a94473e53c794d577f522e7`. Both matrix jobs passed `pnpm test:network`, `pnpm test:all`, `pnpm typecheck` and `pnpm check`.
- The blocking CI gate now exercises trusted/untrusted TLS, same-host redirect, unsafe/private redirect, redirect loop, DNS rebinding rejection, content type, streamed byte limit, request timeout and JSON-LD extraction against the real Node HTTPS client and a local ephemeral HTTPS server.
- The non-blocking public-page staging workflow is committed but not yet run with real URLs. Repository variable `JOBPILOT_STAGING_PROBE_URLS` is not configured; no public probes are active yet. Configure one to five reviewed public HTTPS job pages only after confirming the low-frequency probe is permitted.
- **IA-1 remains open:** browser end-to-end verification, HTTP-level successful intake/session/retry/cancel and cross-tenant denial, privacy/operations review, and PR review are not yet signed off. Keep PR #5 draft.


## 2026-11-26 — Final CI verification for IA-1 network acceptance

- Added a blocking CI step that runs `node --check scripts/staging-job-probes.mjs` and executes the staging runner with an empty `JOBPILOT_STAGING_PROBE_URLS` value. This validates script syntax and the safe skip path without public network access.
- **GitHub Actions run #262** (run ID `45859100750`) passed on Node 24 and Node 26 for exact commit `f333e5aa198d08a3f135dfa05ea745c3ef0de0bc`.
- Both jobs passed the dedicated hermetic HTTPS acceptance suite, the staging-runner no-network smoke step, full Node/Python tests, TypeScript checks and project checks.
- This confirms the local HTTPS harness and staging runner's no-configuration path are CI-verified. It does **not** mean public staging probes have run: `JOBPILOT_STAGING_PROBE_URLS` remains unconfigured and no real public page has been probed by the workflow.
- PR #5 remains open/draft/unmerged. IA-1 still needs browser end-to-end verification, HTTP-level positive-path/ownership coverage, privacy/operations review and final review.


## 2026-11-26 — Initial Instant Apply staging probe source review

- Added `scripts/staging-job-probes.json` with the three initial candidate URLs: OpenAI/Ashby, PolicyMe/Lever and Entefy/Lever.
- OpenAI/Ashby is explicitly disabled: the retrieved Ashby robots file does not disallow the job-page path, but OpenAI's Terms of Use prohibit automatic/programmatic extraction from OpenAI services.
- PolicyMe/Lever is enabled for a narrow metadata/schema compatibility probe. Lever's official Postings API documentation states that published postings are public and may be scraped by third parties; this is not treated as a blanket licence to republish or commercially reuse job content.
- Entefy/Lever is enabled with limits. Its reviewed Terms of Use assert rights in site material and restrict reproduction but did not expressly prohibit automated access. The probe stores neither raw HTML nor job descriptions and does not republish extracted content.
- Updated the staging workflow to use the committed probe configuration by default while preserving the repository variable override. Updated the probe runner to emit an explicit skipped result for disabled entries.
- **Not verified yet:** no live staging probe run was executed from this environment. The GitHub Actions workflow must be run and its output reviewed before claiming live schema compatibility. This review is a technical risk assessment, not legal advice.


## 2026-11-26 — IA-1 expanded acceptance coverage and live staging verification

- Added a test-only Instant Apply fixture adapter in `apps/api/src/server.ts`, enabled only when both `NODE_ENV=test` and `JOBPILOT_TEST_INSTANT_APPLY_FIXTURE=1` are set. It accepts only HTTPS `example.com` URLs and returns deterministic fixture extraction; production URL validation/fetching is unchanged.
- Added a test-only worker-disable switch, also gated by `NODE_ENV=test`, so restart tests can prove that a committed pending outbox item survives API process shutdown and is resumed by a new API process using the same SQLite database.
- Expanded `tests/api.integration.test.ts` to cover successful HTTP intake and session retrieval, duplicate idempotency, conflicting idempotency payload, retry after a deterministic first-attempt failure, cancellation during processing, and cross-user session read/retry/cancel denial.
- Added `tests/instant-apply-recovery.integration.test.ts` for actual API process restart and durable pending-outbox recovery.
- Added `scripts/instant-apply-browser-e2e.mjs`, a dependency-light Chromium DevTools Protocol browser test, and a dedicated Node 24 CI job that installs Chromium via pinned Playwright browser tooling. It covers verified-account login, required consent, launcher submission, extraction failure, progress polling and successful session review.
- Reduced diagnostic leakage: URL validation now returns a generic user-facing rejection rather than propagating resolver internals; unhandled API logs contain only a request ID and error class, and every API response exposes `x-request-id`.
- Updated API contract, IA phase plan, project status and network acceptance docs. PR #5 remains draft and unmerged.
- **Live staging verified:** run `45861327851` on commit `2f7dce6aaacc7a0b546166375e0116b061b0cab8` passed. PolicyMe/Lever and Entefy/Lever both extracted JobPosting JSON-LD with title and company present and no warnings. OpenAI/Ashby was skipped as intended because its probe is disabled.
- **CI verification pending:** the expanded HTTP/recovery/browser acceptance tests and latest privacy/logging changes must pass on the latest PR head before IA-1 can be accepted. Do not infer success from earlier runs; inspect exact head SHA and all CI jobs.
- **Remaining IA-1 gates:** latest-head CI success; manual operational/privacy review (including API/worker shutdown/restart behavior and log redaction); PR review feedback; confirm browser workflow stability. Keep PR #5 draft until all gates are satisfied.
- **Not started:** IA-2 Chrome extension. It remains a second entry point into the same intake pipeline, not a separate backend or application lifecycle.

## 2026-11-26 — IA-1 acceptance evidence and IA-2 handoff

- Verified exact commit a04cfd8383f3d4e27cc5e49882d0210448299173 in GitHub Actions CI run #305 (45862588654). Node 24 and Node 26 each passed the hermetic HTTPS gate, full Node/Python tests, TypeScript and project checks. The dedicated Chromium browser job also passed login, required consent, launcher, extraction failure, progress and session review.
- Live staging: Public Job Page Staging Probes run #1 (45861327851) passed PolicyMe/Lever and Entefy/Lever with JSON-LD title/company extraction and no warnings. OpenAI/Ashby was skipped because it is disabled after source terms review.
- Operational/privacy code review: pending work survives API restart from the durable SQLite outbox; the existing service test also simulates expired-lease recovery. No raw page HTML is persisted. Unhandled API logs include request ID and error class only; URL validation returns a generic message rather than DNS internals. Staging reports metadata only. SQLite outbox remains single-node and is not production horizontally scalable.
- Address-family decision: IA-1 intentionally uses public IPv4-only connections, resolves all A records, rejects any restricted A record and pins the chosen IPv4 address. It does not attempt IPv6 connections; any future IPv6 support must validate and pin AAAA results before being enabled.
- Security hardening after run #305: added a three-per-minute per-user/tenant extraction retry limit and an HTTP test for invalid-state retries followed by 429 RATE_LIMITED. This post-#305 change is awaiting latest-head CI; do not mark the branch fully accepted until it passes.
- Ashby candidate research: official Ashby public posting API docs describe use by an organization to populate its own careers page, not an explicit third-party extraction licence. No replacement Ashby page was enabled. Keep the OpenAI/Ashby candidate disabled pending clearer permission.
- PR #5 was marked ready for review at head 80fb7e53d5f227e57d1f41b0fb65fe6566cf249c after CI run #328 passed. It is open and unmerged; there were zero submitted reviews and zero inline review threads at the time it was marked ready. Do not merge without human review approval.
- IA-2 architecture direction: Chrome MV3 extension is another entry point into the same intake application service/API and session/outbox lifecycle. It must not create another backend or duplicate application records. Recommended auth is a short-lived one-time handoff bound to user/client/nonce/PKCE, exchanged for a scoped short-lived extension token kept only in chrome.storage.session; confirm this auth preference before implementation.

## 2026-11-26 — IA-1 acceptance complete

- Latest verified application/test head before status-only documentation commits: c27204db673787e8f56ead2ddc4d487e24575ea7.
- **GitHub Actions CI run #320 (45863424935): PASS** on Node 24 and Node 26. Both matrix jobs passed hermetic HTTPS acceptance, all Node/Python tests, TypeScript checks and project checks. The dedicated Chromium browser E2E job also passed.
- The HTTP API integration suite passed successful intake/session retrieval, idempotency replay and payload conflict, retry after extraction failure, cancellation during processing, cross-user read/retry/cancel denial, and the three-per-minute retry rate limit with 429 response.
- The API process restart integration test passed: an accepted PENDING outbox item remained durable while the API worker was disabled, then was extracted and marked COMPLETED after a new API process started against the same SQLite database.
- Browser E2E passed verified-account login, required consent enforcement, URL launcher submission, extraction failure UI, progress polling and successful session review.
- Hermetic HTTPS acceptance passed trusted/untrusted TLS, redirect handling/rejection, DNS rebinding rejection before connection, response type/size limits, timeout and JSON-LD extraction through the real Node HTTPS client.
- Live staging run #1 (45861327851) passed PolicyMe/Lever and Entefy/Lever JSON-LD extraction with title/company present and no warnings. OpenAI/Ashby was skipped because disabled after terms review. No replacement Ashby page was enabled because the official API docs do not expressly authorize third-party extraction.
- Privacy/operations code review recorded: no raw page HTML persistence; unhandled API logs carry request ID and error class only; URL validation errors do not expose DNS internals; staging reports metadata only; retry calls are bounded. The SQLite outbox remains single-node and not horizontally scalable.
- PR #5 remains open and unmerged; acceptance is complete on the feature branch. PR metadata/docs are being updated and the change is ready for human review. Do not merge without review approval.
- IA-2 is the next engineering phase. The extension must remain a second entry point into the shared intake application service/API and lifecycle. Recommended authentication is a short-lived one-time handoff bound to user/client/nonce/PKCE and exchanged for a scoped short-lived token held only in chrome.storage.session. Await the auth design preference before implementing the extension authentication flow.


- **PR state update (2026-11-26):** PR #5 is ready for review (not draft), mergeable, open and unmerged. CI run #328 (45864010636) passed on latest head 80fb7e53d5f227e57d1f41b0fb65fe6566cf249c. Review feedback remains pending.


## 2026-11-26 — IA-1 merged; IA-2 browser extension implementation

- **Supersedes earlier PR-state notes above:** PR #5 was merged to `main` on 2026-11-26. Merge commit: `5f51b6304fc5541ae1f08614262af90bf5649b01`.
- **Post-merge CI:** run #332 (`45870143557`) failed in the Chromium browser E2E job while waiting for an initial DevTools page target. Node 24 and Node 26 test matrices, TypeScript and project checks passed. The browser process exposed its DevTools endpoint; the test harness did not find a page target. The final fix reads Chromium's dynamically allocated `DevToolsActivePort` file and creates an initial page through browser-level CDP `Target.createTarget`; CI run #410 verified it. Do not describe main CI as green until the branch run verifies this fix.
- **Active branch:** `feat/instant-apply-extension-ia2`. This branch contains the browser harness fix plus IA-2 implementation; CI and manual Chrome verification are pending.
- **Accepted authentication choice:** one-time authorization code with PKCE S256, not a full OAuth authorization server.
  - 32-byte random code; only SHA-256 hash stored server-side.
  - 60-second expiry; atomic one-time consumption.
  - Bound to authenticated user, tenant, exact configured extension ID, Chrome Identity redirect URI, nonce, PKCE challenge and server-approved scopes.
  - Exchange issues a 32-byte opaque bearer token with 15-minute lifetime; token hash stored server-side; no refresh token.
  - Raw token stored only in `chrome.storage.session`.
  - User logout and password reset revoke extension credentials; explicit extension revoke is supported.
  - `JOBPILOT_EXTENSION_ID` configures the only allowed extension ID and CORS origin.
- **Scopes:** `instant_apply:intake:create` and `instant_apply:sessions:read` only. Extension tokens cannot read profiles/CVs/applications, retry/cancel, generate materials, autofill or submit.
- **Implementation:** added migrations 006/007, `ExtensionAuthService`, authorization/approval/exchange/revoke routes, Manifest V3 popup, Chrome Identity PKCE flow, active-tab capture, user preview/consent and bounded snapshot intake through the existing Instant Apply service/outbox.
- **Snapshot policy:** extension captures bounded visible text, metadata and up to two JSON-LD blocks. The API revalidates schema and size and includes snapshot content in idempotency. Temporary snapshot is deleted after successful extraction or cancellation; a failed snapshot is retained to permit retry.
- **Tests added:** unit coverage for hashed codes, PKCE, nonce/client/verifier mismatch, replay, expiry, scope escalation, password-reset revocation, snapshot size/idempotency and shared outbox parsing; HTTP integration coverage for authorization, exchange, CORS, intake, owner/tenant isolation, scope restrictions, replay and revocation.
- **Verification remaining:** CI on the latest IA-2 branch head; manual Chrome unpacked-extension smoke test using the configured extension ID; production extension ID/privacy/permission review before store distribution. No production readiness or 10k requests/minute capacity claim.
- **Architecture:** keep the extension as a browser adapter only. JobPilot remains the source of truth for identity, tenancy, authorization, consent, intake, extraction, persistence and session lifecycle. No separate extension backend or microservice.

- **Additional IA-2 hardening:** the extension API origin is pinned to an explicit allowlist; this branch permits only local development origins. Production must add the reviewed HTTPS JobPilot origin to `TRUSTED_API_ORIGINS` and its exact optional host permission before distribution. The extension strips common credential-like query parameters and URL fragments before intake, and keeps a stable idempotency key across request retries.


- **IA-2 pull request:** opened draft [PR #6](https://github.com/saturnarians/Jobpilot/pull/6), head `143d7cd50e6181efc987f0c51a40c08f959e6960`, base `main` at merged IA-1 commit. GitHub reports `mergeable: true` / `mergeable_state: unstable` while latest CI is running; no merge conflict is present. Keep draft until latest CI passes and manual Chrome smoke test is completed. Prefer squash merge after approval to avoid carrying the many incremental API file-update commits into main.
- **CI run #396** (`45873599390`) passed Node 24, Node 26 and Chromium browser E2E on commit `644a0febbba77c89f1beaacdbb41a8bc18a3abf6`. The subsequent Chrome Identity user-gesture adjustment and docs updates are being checked by run #398 on current head.


## 2026-11-26 — IA-2 CI green on latest head

- Latest code head: `210d26a22ccdafe04ae85d22c6def300c525ad5f`; the subsequent documentation/memory head is `d73e17977d9aa1d48377990d864058723e4c1253`.
- **CI run #410** (`45874509834`) passed all three jobs: Node 24, Node 26 and Chromium browser E2E. The Node jobs passed the full tests, hermetic HTTPS acceptance, TypeScript and project checks. Chromium reported: "Instant Apply browser E2E passed: login, consent, launcher, failure, progress and session review."
- The browser harness now launches Chromium with `--remote-debugging-port=0`, reads the profile's `DevToolsActivePort` file, then uses browser-level CDP `Target.createTarget` if no page target exists. This avoids both fixed-port allocation races and inconsistent `/json/new` behavior.
- Chrome Identity authorization is a two-click popup flow: first grant the exact local JobPilot host permission; second click launches the interactive identity flow directly from a user gesture. PKCE verifier remains only in popup memory until exchange.
- Draft PR #6 remains open and unmerged. GitHub reports `mergeable: true` and `mergeable_state: clean`; no merge conflict. Keep it draft until a real Chrome unpacked-extension smoke test and human review are complete.
- **Remaining manual check:** load `apps/extension` unpacked in Chrome, set `JOBPILOT_EXTENSION_ID` to the generated extension ID, sign in, approve, capture a public HTTPS job page, confirm, verify the session review page, disconnect, and verify the token is not in local/synced storage.
- The extension build is local-development-only until the real production HTTPS JobPilot origin is added to `TRUSTED_API_ORIGINS` and the exact optional host permission is added to the manifest. No store publication or production readiness claim.


## 2026-11-26 — Final IA-2 documentation-head verification

- CI run #419 (`45874775705`) passed all three jobs on documentation/memory head `d73e17977d9aa1d48377990d864058723e4c1253`: Node 24, Node 26 and Chromium browser E2E. This confirms the full branch state, not only the earlier code head.
- Chromium browser E2E passed login, consent, launcher, failure, progress and session review. The dynamic DevToolsActivePort/CDP target initialization is stable in this run.
- PR #6 remains draft and unmerged for manual Chrome extension smoke test and human review. GitHub reports mergeable with a clean base comparison; no merge conflict.


## 2026-11-26 — IA-2 merged to main

- User confirmed PR #6 was merged. GitHub verified PR #6 is closed with `merged: true`; merge timestamp `2026-11-26T21:02:31Z`; merge commit `e196c15c72ded649cf1caf3de578a2120fd6dbfe`.
- Main branch head observed after merge: `18636ec0ef3ba4565930a1a9b2a88ad56dded5cf`.
- Post-merge GitHub Actions run #433 (`45895779783`) completed successfully on main.
- IA-2 code includes Manifest V3 extension at `apps/extension`, Chrome Identity + PKCE handoff, hashed one-time authorization code, short-lived scoped token in `chrome.storage.session`, user-confirmed bounded page capture and shared Instant Apply intake.
- Next immediate validation: user must run the unpacked extension manually in Chrome. Exact steps in `apps/extension/README.md`: start API at `http://127.0.0.1:3000`; load unpacked `apps/extension`; copy generated extension ID; restart API with `JOBPILOT_EXTENSION_ID=<id>`; connect in two popup clicks; sign in/authorize; capture a public HTTPS job page; review and consent; verify session result; disconnect and inspect session storage.
- Current extension allowlist and manifest only support `http://127.0.0.1:3000` and `http://localhost:3000`. Production distribution requires explicit reviewed HTTPS origin added to `TRUSTED_API_ORIGINS` and exact optional host permission in `manifest.json`, published extension ID, privacy notice, permission rationale, source terms and Chrome Web Store review.
- Documentation reconciled: `docs/PROJECT_STATUS.md`, `docs/phases/instant-apply.md`, and root `README.md` updated to reflect merge and current gates.
- Production readiness remains unapproved: PostgreSQL, independently scalable workers, private object storage, real email/ClamAV, backup/restore, monitoring, security/accessibility, production deployment, and representative load/soak/failure testing remain outstanding. No 10k requests/minute capacity claim.

## 2026-11-26 — IA-2 manual Chrome smoke test

- Ran the unpacked extension in Chrome on Fedora against a local API (`pnpm dev`, Node 26, `ENABLE_DEV_AUTH=true`). Extension ID `ehegponmappdinopknmcpajdmkimiecj` is derived from the unpacked path (no manifest `key`).
- **Passed manually:** two-click connect, sign-in and explicit authorization; capture of a real Jobberman posting; review and consent; intake; extraction to `EXTRACTED`; session review page. One-time code replay returned 401 (curl against the same server).
- **Bugs found and fixed in [PR #7](https://github.com/saturnarians/Jobpilot/pull/7)** (CI green on Node 24/26 and Chromium):
  - Chrome attaches the user's JobPilot session cookie to extension requests once host permission is granted; that tripped the CSRF guard (403). Bearer requests now ignore the cookie, so the token's scopes are the only authority.
  - Chrome omits `Origin` on extension GETs; session polling returned 403. Bearer GETs without `Origin` are now accepted; wrong origins and origin-less POSTs are still rejected.
  - Popup dropped JSON-LD blocks over 3,000 chars (Jobberman's `@graph` is 12.5 KB) and the extractor ignored `@id` employer references, so company became the site name. Popup now sends only `JobPosting` nodes with employer resolved; the extractor resolves `@graph` references and maps `TELECOMMUTE` to `Remote (<location>)`.
- **Still to confirm:** after Disconnect, `chrome.storage.session/local/sync` are all empty. The token is only ever written to `chrome.storage.session` (observed while connected).
- Other job boards' JSON-LD layouts are untested. No production readiness claim.

## 2026-11-26 — IA-3a session matching and drafts

- Branch `feat/instant-apply-ia3a-matching` (from `main`, independent of PR #7).
- Added `POST /api/v1/instant-apply/sessions/:id/match` and `/draft-materials`. They reuse `scoreJob`/`draftApplicationMaterials`, owner + tenant scoped, `409` until `EXTRACTED`, drafts rate-limited 10/min. Extension tokens cannot call them (scope allowlist unchanged).
- Decision (user, option b): link drafts to sessions with a nullable `generated_materials.instant_apply_session_id` rather than inserting captured jobs into the public `jobs` feed. Because `job_id` was `NOT NULL REFERENCES jobs(id)`, migration `009_materials_instant_apply_link.sql` rebuilds the table once (guarded on the new column, foreign keys off, `foreign_key_check` before commit) with `CHECK (exactly one of job_id / instant_apply_session_id)`.
- Shared helpers in `server.ts`: `loadProfileFacts`, `readMatchPreferences`, `saveCoverLetterDraft` now serve both feed-job and session routes.
- Review page: **Check match** (user-entered keywords) and **Draft cover letter**; results are rendered as text only.
- Verified locally on Node 26: `pnpm test` 66 pass (new upgrade test `tests/materials-migration.test.ts`, extended `tests/api.integration.test.ts`), `test:network` 10 pass, typecheck, check, and browser E2E (now also clicks match and draft) with Google Chrome.
- Limits: matching is still keyword-based and needs user-entered keywords; no requirement extraction (IA-3b). Draft quality depends entirely on profile facts.

## 2026-11-26 — IA-3b requirement evidence states

- Branch `feat/instant-apply-ia3b-evidence` (from `main` after PRs #7 and #8 merged).
- **User decisions:** "verified" = user-confirmed (new `POST /api/v1/profile/facts/:id/confirm`; the existing upsert already resets `verified` on edit); evidence is a per-job checklist the user answers, with word overlap only as a suggestion.
- **Extraction:** `NormalizedJobPosting.requirements` from `<li>` items under requirement-like headings in the JSON-LD description, plus `skills`, `educationRequirements`, `experienceRequirements`. Real Jobberman posting yields its 6 listed requirements + "Education: Diploma" + "At least 12 months of relevant experience"; the responsibilities list is excluded. Plain-text descriptions yield only structured fields (`shortcut:` comment in the extractor). Sessions extracted earlier have no requirements; re-capture them.
- **Evidence:** pure `assessRequirements` in `packages/matching`. `VERIFIED_MATCH` needs HAVE + confirmed fact; HAVE + unconfirmed fact stays `NOT_EVIDENCED`; GAP is `CONFIRMED_GAP`. Answers live in `instant_apply_requirement_answers` (migration 010) and are pinned to the requirement text.
- **Drafts:** session drafts now claim only facts linked with HAVE (previously all profile facts).
- **Review page:** checklist with fact picker (suggestion preselected), I have this / I don't / Clear / Confirm, and an inline "Add a profile fact" form. All third-party text rendered via `textContent`.
- Verified locally on Node 26: `pnpm test` 69 pass, `test:network` 10, typecheck, check, browser E2E (adds fact, links, confirms, marks gap) with Google Chrome.

## 2026-11-26 — IA-3c tailored CV and screening answers

- Branch `feat/instant-apply-ia3c-materials`, stacked on IA-3b (PR #9).
- **User decisions:** deterministic now (no LLM; provider-neutral port and fallback stay as planned in `docs/llm-strategy.md`); screening questions are pasted by the user from the employer's form.
- `draftTailoredCv` and `draftScreeningAnswers` in `packages/matching` use only facts linked with HAVE. Gaps/unanswered requirements are excluded and counted in warnings. Sensitive questions (salary, visa/right to work, citizenship, disability, gender, race, religion, age, criminal record, health, marital, union, veteran) are always `NEEDS_USER_INPUT`, even when a fact matches.
- Routes: `POST /instant-apply/sessions/:id/tailored-cv` and `/screening-answers`; same draft rate limit. `saveCoverLetterDraft` generalised to `saveMaterial(type, content, draft)`.
- Migration 011 rebuilds `generated_materials` to allow `TAILORED_CV` and `SCREENING_ANSWERS`. `rebuildOnce` now guards on the `schema_migrations` version (009 and 011), since 011 adds no column. Ran cleanly on a copy of the local dev DB.
- Verified locally on Node 26: `pnpm test` 70, `test:network` 10, typecheck, check, browser E2E (now also drafts CV and answers) with Google Chrome.

## 2026-11-27 — IA-3d approval gate

- Branch `feat/instant-apply-ia3d-approval-gate`, stacked on IA-3c (PR #10) → IA-3b (PR #9).
- `POST /api/v1/instant-apply/sessions/:id/prepare` is the Instant Apply guided handoff. It requires `consent: true` and 1–10 `materialIds` that belong to this session and user. Any unapproved one returns `409 MATERIALS_NOT_APPROVED` with the IDs. It reuses `ApplicationService.create` (idempotency key `instant-apply:<sessionId>`) and `application_events` (`APPLICATION_PREPARED` with material IDs), and returns the employer URL with `automatedSubmission: false`.
- Review page: "Your drafts" list with Approve/Reject (existing `PATCH /materials/:id/review`), consent checkbox and "Open employer site with approved drafts", which opens only an `https:` URL returned by the server.
- Not changed: feed-job `POST /jobs/:id/prepare` (carries no materials). Approving a draft does not freeze the facts it claims; a later fact edit doesn't revoke approval.
- Verified locally on Node 26: `pnpm test` 70, `test:network` 10, typecheck, check, browser E2E (handoff refused before approval, accepted after) with Google Chrome.


## 2026-11-27 — URL-prefix Job Preparation M0 capability audit

- **Branch:** \`docs/job-preparation-m0-audit\`, based on audited main commit \`ee0ecd8ff5a045b8ced04d035f65072b6fc829a9\`.
- Added \`docs/features/job-preparation/M0-capability-audit.md\` and routed agents to it from \`docs/index.md\`.
- Audited the live repository tree, API routes, feature packages, SQL migrations, extension manifest/client, current API contract, feature docs, tests and latest main workflow.
- **Verified current main CI:** workflow run #458 (run ID \`45916767909\`) succeeded for Node 24, Node 26 and Chromium browser E2E on commit \`ee0ecd8ff5a045b8ced04d035f65072b6fc829a9\`.
- Existing functionality to reuse: \`/launch?url=\` and Instant Apply intake/session/outbox; SSRF-safe public HTTPS extraction; extension snapshot intake; profile facts and CV document storage; deterministic matching and requirement evidence; cover-letter, tailored-CV and screening-answer drafts; material review; application handoff and audit events.
- **Critical gap:** JobPilot has user-scoped profile facts and CV documents, but no named candidate-profile aggregate, profile-specific facts, profile-to-CV association, selected profile ID or profile version pinned to a preparation. Current session matching/drafting loads all user/tenant facts.
- **Critical gap:** generation opt-in is not operational. Execution preferences and DRAFT/AUTOFILL/SUBMIT consent records are persisted, but no generation policy/orchestrator consumes them. AUTONOMOUS execution preference must not be treated as permission for automatic document generation.
- **Other gap:** Chrome extension is popup-based; no side panel/overlay. CV uploads are stored and validated but are not parsed into profile facts. Materials have claims/warnings/review state but no explicit version/profile provenance fields.
- **Architecture finding:** package-oriented modular monolith with DDD/ports-adapters intent; several services still depend directly on concrete SQLite persistence and route composition is concentrated in \`apps/api/src/server.ts\`. Do not create a parallel preparation backend or duplicate job/material/application lifecycle.
- **Production limits:** SQLite, API-process outbox worker and local CV filesystem remain single-node/development-oriented; no production PostgreSQL adapter or distributed queue was found. 10,000 requests/minute is not verified.
- **Documentation drift recorded:** Instant Apply status text and the consolidated project status predate the audited main head/IA-3 work and need reconciliation before M1 implementation.
- **M0 status: COMPLETE.** No runtime code or schema changed and no local tests were run as part of this documentation-only audit. See the audit for detailed evidence, reuse map, limitations and M1 entry criteria.
- **Next step:** M1 design/contract work: candidate-profile aggregate and migration/backfill, per-job profile selection/version pinning, generation opt-in and budget enforcement, material provenance/versioning, and extension overlay contract.

## M4.1 — PostgreSQL foundation progress (2026-11-27)

- User explicitly chose PostgreSQL running in Docker first.
- PostgreSQL 18 Docker Compose service is being added with a named persistent volume, health check, loopback-only port binding, and a baseline schema derived from SQLite migrations 001–012.
- Use Postgres.js 4.1.1 (ESM, zero runtime dependencies) for the async PostgreSQL client. The app currently makes synchronous SQLite calls directly across services and routes; do not attempt a sync compatibility shim or spawn psql for request handling.
- M4.1 is foundation only. The API is still SQLite-backed until M4.2 ports services and route handlers to asynchronous query/transaction contracts and adds full PostgreSQL integration coverage.
- Docker local password fallback is development-only. Never use it in shared or production environments. DATABASE_URL must be provided via an ignored local .env file or secret manager.
- CI run #45952500407 passed on Node 24, Node 26, Chromium browser E2E and PostgreSQL integration. It verified PostgreSQL 18 startup, baseline migration, parameterized query, transaction rollback and candidate-profile schema presence.


## M4.2a — Async persistence port progress (2026-11-27)

- Added packages/persistence/src/database-port.ts with QueryExecutor and DatabasePort async contracts.
- PostgresDatabase and SqliteStore now implement the same async query/queryOne/execute/executeScript/transaction port. SQLite serializes async transactions with a FIFO promise lock to avoid interleaving work on its single connection.
- Added tests/persistence-port.test.ts for parameter binding, transaction commit and rollback.
- Domain services and server handlers still use the original synchronous SQLite calls; M4.2b must migrate those call sites and tests before PostgreSQL can be selected by the API.


## M4.2a verification (2026-11-27)

- CI run #45952970197 passed: Node 24 and 26 full tests/typecheck/project checks, PostgreSQL 18 baseline migration and adapter integration, and Chromium Instant Apply browser E2E.
- Corrected the PostgreSQL 18 Docker named-volume mount to /var/lib/postgresql (the official image changed PGDATA and VOLUME paths in v18). Keep this path for PostgreSQL 18+; do not revert it to the pre-v18 /var/lib/postgresql/data mount.
- M4.2b remains open: migrate existing domain services and HTTP handlers off synchronous direct SQLite calls before enabling PostgreSQL for the API.


## M4.2b progress — ApplicationService (2026-11-27)

- `packages/applications/src/application-service.ts` now depends on the async `DatabasePort`, not `SqliteStore` or direct SQLite statements.
- Converted create/idempotency, list, get and status transition operations to async parameterized queries. Create and transitions run in database transactions; PostgreSQL transition uses `SELECT ... FOR UPDATE` to avoid concurrent invalid status transitions.
- API handlers now await application service calls; persistence tests were updated to async and retain owner/tenant isolation and idempotency assertions.
- SQLite adapter strips `FOR UPDATE` because SQLite uses serialized `BEGIN IMMEDIATE` transactions; `$1..$n` placeholders remain portable and are converted to SQLite `?` placeholders.
- M4.2b is not complete: identity, extension auth, candidate profiles, CV metadata, outcomes, execution settings, Instant Apply and raw SQL in API routes still use synchronous SQLite calls.


## M4.2b progress — ExecutionSettingsService (2026-11-27)

- Migrated `ExecutionSettingsService` to async `DatabasePort` operations for preference reads/upserts and consent grant/list/revoke.
- Revoke is transaction-scoped and returns the persisted revoked record; repeated revocation fails closed with NOT_FOUND.
- Updated execution settings API handlers to await service calls. Added `tests/execution-settings-persistence.test.ts` for default mode, tenant isolation, invalid mode, consent lifecycle and repeated-revoke behavior.
- Relaxed persistence-port row generics from `Record<string, unknown>` to `object`, allowing typed domain row interfaces without artificial index signatures.
- Still pending: identity, extension auth, candidate profiles, CV metadata, outcomes, Instant Apply, rate limits, jobs/saved jobs/generated materials and all raw SQL in API handlers.


## M4.2b progress — AuthService (2026-11-27)

- Migrated `AuthService` from concrete synchronous `SqliteStore` calls to async `DatabasePort` queries and transactions.
- Registration creates tenant, user and verification token atomically. Email verification, password reset, session rotation and token lifecycle use transaction boundaries; session lookups and logout are async.
- Login normalizes email to lowercase and keeps the dummy scrypt verification for unknown accounts. Duplicate email errors normalize PostgreSQL SQLSTATE 23505 and SQLite unique-constraint errors to `EMAIL_TAKEN`.
- Updated API authentication handlers and affected tests to await AuthService methods, including identity, application, candidate-profile, CV, Instant Apply and extension-auth fixtures.
- The application API is still SQLite-backed because the other synchronous services and raw SQL routes have not yet migrated; no PostgreSQL cutover is claimed.


## M4.2b progress — ExtensionAuthService (2026-11-27)

- Migrated `ExtensionAuthService` to async DatabasePort operations for one-time authorization-code issuance, PKCE exchange, token resolution, token revocation and user-wide credential revocation.
- PKCE exchange locks the code row (`FOR UPDATE`), checks expiry/client/redirect/nonce/challenge, atomically marks the code consumed and issues the scoped access token in the same transaction. This preserves replay resistance under concurrent exchanges.
- API handlers now await extension-auth operations. Existing hashed credentials, short token TTL and exact extension-ID binding are preserved.
- Remaining synchronous persistence includes candidate profiles, CV metadata, outcomes, Instant Apply, rate limiting, job/saved-job/generated-material routes and other raw SQL in the API. PostgreSQL is still not wired into API composition.


## M4.2b progress — CV metadata persistence (2026-11-27)

- Migrated `CvStorageService` metadata list/upload/delete to `DatabasePort` async operations. File bytes remain private filesystem objects; no object-storage provider or shared-volume guarantee is introduced here.
- Upload validates file signature/size, writes the private file, runs ClamAV in production, then inserts metadata. If scanning or metadata insertion fails, the file is removed best-effort. Scanner-unavailable and infected states remain distinct.
- Delete reads the tenant-scoped storage key, deletes metadata, then unlinks the private file. File cleanup remains best-effort because database and filesystem operations cannot share one atomic transaction.
- API handlers and CV storage tests now await these methods. CandidateProfileService still needs migration; its CV association/version refresh remains a SQLite dependency until then.


## M4.2b progress — OutcomeService (2026-11-27)

- Migrated `OutcomeService` to the shared async DatabasePort. Detection, tenant-scoped idempotency, list, correction, dismissal, deletion and audit inserts now use parameterized asynchronous queries.
- Detection and every correction/dismissal/deletion plus its audit record execute in one transaction. Mutations lock the target outcome row in PostgreSQL with `FOR UPDATE`; SQLite strips the lock clause while its serialized `BEGIN IMMEDIATE` transaction protects the same invariant.
- Updated API outcome handlers and outcome tests to await service operations.
- Remaining: CandidateProfileService, InstantApplyService, rate-limit consumption, jobs/saved jobs/generated-material route SQL and other direct synchronous SQLite calls in the API.


## M4.2b progress — CandidateProfileService (2026-11-27)

- Migrated `CandidateProfileService` to async `DatabasePort` for list/get/create/update, shared-fact/CV association, immutable version snapshots, profile presentation confirmation, session profile selection/snapshots, generation preferences and per-job generation consent/budget checks.
- Profile writes and version snapshots share transactions. Session selection locks the intake session and atomically updates the selected profile snapshot, clears requirement answers and revokes previous generation grants. Consent grant locks the session and checks the selected snapshot before persisting the grant.
- PostgreSQL unique violations (23505) and SQLite unique errors map to the existing profile conflict domain error. SQLite continues to adapt `$n` placeholders and strips `FOR UPDATE` while using serialized `BEGIN IMMEDIATE` transactions.
- API handlers and CandidateProfileService tests now await these operations. InstantApplyService, raw API SQL, rate-limit consumption, job/saved-job/generated-material writes and production DB composition remain outstanding.


## M4.2b progress — Rate limiting (2026-11-27)

- Added `consumeRateLimit` to DatabasePort. SQLite executes the bucket read/reset/increment inside the adapter's serialized transaction; PostgreSQL uses a single atomic `INSERT ... ON CONFLICT DO UPDATE ... RETURNING` statement to avoid race-prone read/modify/write sequences.
- Converted the API rate-limit helper and all its call sites to await the async port. Added integration assertions for first/second/over-limit/window-reset behavior in both SQLite and PostgreSQL test paths.
- InstantApplyService/outbox and remaining direct route SQL are still SQLite-specific; PostgreSQL API composition is not enabled yet.


## M4.2b progress — InstantApplyService (2026-11-27)

- Migrated `InstantApplyService` to async DatabasePort for intake creation/idempotency, session reads, cancel/retry, outbox claiming, lease renewal/attempt tracking, extraction completion/failure and snapshot cleanup.
- Intake and idempotency records are written in one transaction. Concurrent duplicate requests use the unique idempotency key as the arbiter and re-read the existing session when payload hashes match.
- Outbox claims lock the selected row with `FOR UPDATE`; the claim and session transition to PROCESSING share a transaction. PostgreSQL provides row locking; SQLite serializes its single-connection transactions.
- API handlers and Instant Apply tests now await the service. The worker loop remains in-process and guarded per API process; M4.3 must externalize execution, add operational retry/backoff/dead-letter handling and ensure independent worker deployment.
- Remaining M4.2b work: direct SQL in API handlers for requirement answers/material persistence/jobs/saved jobs, production database composition and full PostgreSQL end-to-end API tests.

## 2026-11-27 — Single-instance SQLite deployment decision

- **Accepted:** ADR-0002 selects one JobPilot API instance using SQLite as the primary database for the initial deployment. PostgreSQL and horizontal API scaling are deferred until measured workload, availability, storage or operational requirements justify revisiting the decision.
- The SQLite database must live on durable private persistent block storage. One API process owns the database; never share the file across replicas or place it on a network filesystem.
- Production must use the supported native SQLite driver. Configure and verify WAL mode and a bounded busy timeout; keep write transactions short and avoid network calls inside transactions.
- Tenant isolation, idempotency, transaction safety, durable background-job recovery, coordinated database/CV backups and restore testing remain mandatory.
- Updated the platform architecture, production runbook, agent index, phase plan, project status and deferred PostgreSQL migration reference. Removed the unused PostgreSQL service and volume from the default Docker Compose stack; PostgreSQL adapter artifacts remain experimental future-scale work.
- **Verification status:** documentation and Compose configuration updated on `feat/jobpilot-gate1-engineering-completion`. No application code migration, Docker Compose run, local tests, load test or production deployment was performed as part of this decision change. Validate the Compose stack and the documented SQLite runtime settings in an executable workspace before marking the deployment gate verified.
## 2026-11-27 — Documentation reconciled with main

- Compared docs against `main` at `b397cc9` (CI run #536 green). Every route in `docs/api_contract.md` and `docs/features/job-preparation/api-contract.md` exists in `apps/api/src/server.ts`; the documented error codes (`PROFILE_REQUIRED`, `PROFILE_VERSION_MISMATCH`, `GENERATION_DISABLED`, `CONSENT_REQUIRED`, `BUDGET_EXHAUSTED`, `MATERIALS_NOT_APPROVED`) are emitted; SQLite sets WAL and `busy_timeout=5000`; the side panel is in the extension manifest; PostgreSQL is not wired into the API and Compose has no PostgreSQL service.
- Corrected stale status: PRs #12 and #13 are merged (not open / "active branch"); IA-3a–d are merged; `PROJECT_STATUS.md` sections 6, 7 and 9 and the PRD release gates now follow ADR-0002 instead of requiring PostgreSQL/independent workers; removed literal `\n\n` text.
- Found: execution-preference/consent HTTP routes have service-level tests (`tests/execution-settings*.test.ts`) but no HTTP integration test. `server.ts` still has 33 direct synchronous `store.db.prepare` calls (M4.2b remainder). *Superseded: the HTTP test was added (`tests/execution-settings.api.integration.test.ts`) and PR #17 removed every direct call; see the entries below.*
- Docs-only change; no code or tests changed.

## 2026-11-27 — Execution API route coverage and contract reconciliation

- Added `tests/execution-settings.api.integration.test.ts`, which starts the real API process and exercises the execution-preference and consent HTTP routes rather than calling the service directly.
- The HTTP test covers unauthenticated access, default `APPROVAL_REQUIRED`, valid and invalid preference updates, isolation between two registered tenants, CSRF rejection, consent validation, grant/list/revoke, cross-tenant revocation denial, and repeated-revocation rejection.
- Corrected Section 6 of `docs/api_contract.md`: it now distinguishes the implemented preference/consent CRUD routes in Section 7 from the unimplemented execution-run/orchestration/autonomous-submission routes.
- **Verification status:** the new integration test has been committed to the work branch but has not yet been executed in this environment. Do not treat route coverage as passing until CI runs it successfully on the supported Node 24/26 matrix.
- **Still open:** M4 API persistence migration. `apps/api/src/server.ts` still contains direct synchronous SQLite access for readiness, profile facts, requirements, jobs, saved jobs, materials, handoff audit writes and generation-budget transactions. The async `DatabasePort` exists and several domain services use it, but this remaining route-level SQL has not been migrated in this change. Keep M4 open; do not claim the persistence boundary is complete.
- **Next action:** run the new route test and full CI; then migrate the remaining API SQL to the async `DatabasePort` with transaction and tenant-isolation coverage, followed by a static check that prevents direct database-driver access from returning to API handlers.


## 2026-11-27 — M4.2c API persistence boundary migration (PR #17)

- Branch: `fix/m4-sqlite-persistence-boundary`, based on current `main`; draft PR: https://github.com/saturnarians/Jobpilot/pull/17.
- Added `packages/persistence/src/api-persistence.ts`, an HTTP-facing repository over the existing async `DatabasePort`. Migrated route-level SQL from `apps/api/src/server.ts`: readiness, profile facts, requirement answers, job search/detail, saved jobs, generated materials, application audit events and job-source health.
- Verified by source inspection after the migration: no `store.db`, direct `.prepare()`, raw SQLite transaction statements or legacy `loadProfileFacts` helper remain in `apps/api/src/server.ts`. The API composition root still instantiates the accepted `SqliteStore` adapter and injects it into domain services and `ApiPersistence`.
- Profile fact upsert/confirmation and requirement-answer writes use async transaction operations. Generated-material persistence rechecks session ownership, consent state, selected profile/version, material allowlist and remaining budget in the same transaction as the insert. SQLite's serialized write transaction prevents concurrent requests from overspending the budget.
- Added `tests/api-persistence.test.ts` for tenant/user isolation, session ownership, failed-insert rollback and concurrent generation-budget enforcement. Added `tests/architecture-boundaries.test.ts` to reject direct database access in API source.
- Preserved ADR-0002: SQLite remains the initial database, one API process owns its durable private database file, and no scale-out or PostgreSQL cutover is included. Updated `docs/PROJECT_STATUS.md`, `docs/index.md`, and `PHASES.md` to align the roadmap with this decision.
- **Verification status:** CI run #565 passed on head `4cb5b800e07786ee9aa0f2fbf6d402a39ba64427`: Node 24 and 26 each passed 83 tests with 0 failures and 1 skip, TypeScript checks and project checks; Chromium Instant Apply browser acceptance passed; PostgreSQL adapter/schema integration passed; and the SQLite backup/restore compatibility test passed. Tenant-isolation, concurrent-budget, rollback and architecture-boundary tests passed. This is code-level and local backup/restore evidence only; it does not establish production backup durability, load capacity or production readiness.
- **Next action:** inspect PR #17 checks, fix any compile/test failures, rerun CI, then review the complete diff before marking the PR ready. Do not merge without the user's explicit instruction.

## 2026-11-27 — M4.3 separate-process SQLite worker implementation

- **Branch:** `feat/m4-3-sqlite-worker-process`, based on main commit `8a2c07a5c70c30b023b9137d52af966eb064acb0` (M4.2c PR #17 merge).
- **Accepted architecture:** one API process plus a separate Instant Apply worker process on the same host, sharing the same durable local SQLite file. The API remains single-instance; no SQLite network filesystem, multi-host worker, Redis, Kafka or PostgreSQL runtime.
- Added `apps/worker/src/main.ts` and `pnpm worker`. Production API requests only commit the outbox row; worker process polls and executes queued extraction tasks. Existing inline execution is now explicitly test-only for legacy HTTP/browser harnesses.
- Added SQLite migration 013 for `lease_owner`, `max_attempts`, `last_error_code` and `dead_lettered_at`; updated the dormant PostgreSQL baseline shape for schema parity.
- Queue claims use transactionally serialized SQLite writes, lease expiry and a per-worker lease-owner fencing token. A stale worker cannot acknowledge a task after another worker reclaims it.
- Added bounded exponential retry with jitter (five attempts by default, one-second base, fifteen-minute maximum delay), terminal dead-letter state and owner-authorized manual retry reset. Processing semantics are at-least-once, not exactly-once.
- Hardened SQLite `applyOnce` and `rebuildOnce` to re-check migration state after acquiring `BEGIN IMMEDIATE`, preventing two processes starting together from applying the same migration twice.
- Added `tests/instant-apply-worker.test.ts` for independent-connection claim exclusion, transient retry, dead-letter/manual recovery and a real child worker process consuming a queue item created by the parent process.
- Updated ADR-0002, README, `docs/index.md`, `PHASES.md`, `docs/PROJECT_STATUS.md` and the production runbook. The same-host shared database constraint and remaining operational gates are explicit.
- **Verification:** GitHub Actions CI run #609 passed on exact head `eba4449c64f070692df59963574fa92c9cd98159`. Node 24 and Node 26 each passed 91 tests (90 passed, 0 failed, 1 skipped), all 26 Python collector tests, TypeScript and project checks (67 required files). Hermetic HTTPS acceptance passed 10/10; Instant Apply Chromium browser acceptance passed; PostgreSQL baseline/adapter integration passed. Worker-specific tests passed for active-lease exclusion across independent connections, retry/backoff, dead-letter/manual retry, expired-lease recovery, stale-worker fencing, two standalone workers without duplicate claims, a restarted worker reclaiming an expired lease, API restart recovery and graceful SIGTERM shutdown.
- **Status:** core M4.3 implementation is verified by CI; milestone remains in progress because production supervision, queue-age/worker health alerts, measured tenant fairness/concurrency, production WAL/busy-timeout validation, durable backup/restore, representative contention/load/soak and incident recovery remain open. No 10,000 requests/minute capacity claim is made.

## 2026-12-04 — Stagehand prefill rehearsal and grounded AI drafting

- Branch: `feat/stagehand-prefill-and-grounded-generation`, based on `main` at `bd88fbf`.
- Added `packages/browser-prefill`: pure field planner (label rules mirror `apps/extension/fill-form.js`, parity tested), rehearsal use case with consent scope `PREFILL_REHEARSAL_NO_SUBMIT`, exact Greenhouse/Lever host allowlist, redirect and challenge handoff, read-back verification and a value-free audit summary; Stagehand v4 (MIT) `BrowserSession` adapter with an optional AI field locator that sends fact keys only; developer CLI `pnpm prefill:rehearse`.
- Added `packages/generation`: provider-neutral `TextGenerationPort`, Gemini REST adapter (key in header), fenced prompts, grounding validator (cited linked fact ids only; untraceable numbers dropped), per-process daily budget, timeout and template fallback. Wired into session `tailored-cv` and `cover-letter` routes; off unless provider, key, model and data-use review are configured.
- Registered `greenhouse-rehearsal` and `lever-rehearsal` as `DISABLED`, `supportsSubmit: false`. `manual-web` remains the only enabled adapter.
- **Verification (local, Node 22.23.5, this container):** full Node suite 113 tests: 112 pass, 0 fail, 1 skipped (pre-existing skip); `tsc --noEmit` and `node scripts/check-project.mjs` pass. `tests/stagehand-session.integration.test.ts` ran Stagehand against Google Chrome on a local Lever-shaped form: filled and verified name, email, LinkedIn, country and CV upload; left the visa question, declaration and unconfirmed phone for the user; hidden honeypot not listed; zero form POSTs.
- **Not verified:** live Greenhouse/Lever postings, the Gemini API with a real key, the Stagehand `observe()` AI locator with a real model, Node 24/26 CI. No HTTP route or UI exposes the rehearsal yet.
- **Next action:** run CI; add the rehearsal route with persisted consent/runs through the outbox; capture real portal fixtures; manual check on live postings before enabling either adapter.

## 2026-12-04 — PR #23 merged; prefill rehearsal API, worker and UI

- PR #23 (Stagehand prefill rehearsal engine and grounded AI drafting) merged to `main` at `f137efb` on the user's instruction; branch CI had passed on Node 24/26, Chromium browser acceptance and PostgreSQL integration, and the real-Chrome Stagehand test ran (not skipped) on both Node versions.
- Branch `feat/prefill-rehearsal-api-ui`: migration 013 `prefill_rehearsals` (row is its own leased work item); `PrefillRehearsalService` (consent, idempotency, one active run per job, lease reclaim with 2-attempt cap, consent re-check at run time, value-free report, 3 MB screenshot cap, 7-day screenshot retention); `CvStorageService.copyForUpload` (owned CV only, CLEAN scan required in production, temp copy under original name, cleanup); API routes in `docs/api_contract.md` §7.6 with rate limit 5/hour; worker joins the existing 5-second poll; session-page rehearsal section; CSP `img-src 'self'`.
- Tests: `tests/prefill-service.test.ts` (6), `tests/prefill-api.integration.test.ts` (2, real API process with `JOBPILOT_TEST_PREFILL_FIXTURE`), and the Chromium browser E2E now drives the rehearsal from the session page, including consent refusal, report rendering and the screenshot loading under the CSP.
- **Verification (local, Node 22.23.5):** full Node suite 121 tests, 120 pass, 0 fail, 1 pre-existing skip; `tsc --noEmit`, project check and the Chromium browser E2E pass.
- **Not verified:** live Greenhouse/Lever postings; Chrome in the production image.

## 2026-12-04 — PR #24 merged; autopilot features built and disabled

- PR #24 (prefill rehearsal API, worker, UI) merged to `main` at `bf674e2` on the user's instruction after CI passed.
- Branch `feat/autopilot-features-disabled`, at the user's request to add ApplyPilot-style behaviour switched off: remembered screening answers, sensitive-question defaults (work authorization, sponsorship, salary, notice, relocation, EEO) and autonomous submit with confirmation detection. Flags `JOBPILOT_AUTOPILOT_*` all default off.
- Deliberately not built: CAPTCHA solving (conflicts with `docs/automation-safety.md` §3) and stored ATS logins (not needed for Greenhouse/Lever).
- **Verification (local, Node 22.23.5):** 136 tests, 135 pass, 0 fail, 1 pre-existing skip; real-Chrome submit tests (thank-you page → SUBMITTED, unchanged form → SUBMISSION_UNKNOWN, one POST each); tsc, project check and Chromium browser E2E pass. Not verified: live Greenhouse/Lever confirmation pages.
- Migration 014 rebuilds `prefill_rehearsals` (mode, submit consent, SUBMITTED/SUBMISSION_UNKNOWN, CHECK that `submitted=1` only on a SUBMITTED submit run) and adds `application_answers`. Crashed submit runs become SUBMISSION_UNKNOWN and are never re-run; a job with a SUBMITTED or unknown run refuses another submit.
- Follow-up on the same branch at the user's request: per-user choice of autopilot submit (execution mode `AUTONOMOUS`, checked at queue and run time); `packages/security/src/secret-box.ts` (AES-256-GCM, `JOBPILOT_DATA_ENCRYPTION_KEY`, AAD-bound); encrypted category answers (EEO, salary, visa…); encrypted stored logins (`ats_credentials`, write-only password API, login step by selector, never sent to a model); "Submission not yet confirmed" wording with a manual-submit link; dev-only headful wait for the user to solve a verification check; one-person CLI gains `--submit --i-consent-submit`, `--answers` and the headful wait.
- CAPTCHA solving (CapSolver) requested again for dev only; declined again for the same reason (defeats the employer's access control; dev and production code would behave the same). The headful human-solve wait was offered instead.
- Confirmation pages: Greenhouse `/jobs/<id>/confirmation` pages with "Thank you for applying" text confirmed from public pages and saved as fixtures; Lever `/thanks` and "Application submitted" recognised, custom employer success pages fall to manual. No real submission was made to any employer.
- Decision (user, 2026-12-04): JobPilot stores no external logins or session cookies. Removed the stored-login feature from this branch before merge (`ats_credentials`, credentials service and API, login step, `atsLogin` flag); sign-in portals are filled by the extension in the user's own Chrome. A test fails if a credential/cookie table or column appears. Saved answers now also flow to the extension's `fill-data` behind the same switches.
- Encryption limited to sensitive answers; SecretBox ciphertexts carry a key id, `JOBPILOT_DATA_ENCRYPTION_KEY_PREVIOUS` supports rotation, `pnpm data-key:rotate` re-encrypts (exits 1 on unreadable values). Procedures in `docs/operations/encryption-keys.md`; data split in `docs/architecture/data-boundaries.md`. Gaps recorded: billing, structured work history, export/deletion.
- Structured resume (user request: "backend stores structured resume/profile JSON and generates tailored answers via API"): JSON Resume subset (`packages/resume`, MIT schema v1.x) with strict validation, migration 015 `resume_profiles` (one versioned document per user, optimistic concurrency), `GET/PUT/DELETE /api/v1/resume` and `/export`; resume fields feed `fill-data` and the rehearsal (confirmed facts win on the same key); AI screening answers grounded in linked facts + cited resume lines, sensitive questions never sent, template fallback; approved screening answers reach the extension via `fill-data`. 151 tests locally: 150 pass, 0 fail, 1 pre-existing skip; tsc, project check and Chromium browser E2E pass.

## 2026-12-04 — PR #25 merged; resume editor, billing, data export and deletion

- PR #25 merged to `main` at `96332d5` on the user's instruction (CI green).
- Branch `feat/resume-editor-billing-account-data`:
  - `/resume` editor page over the JSON Resume API (basics, links, work, education, skills, JSON import/download, version-checked saves).
  - Billing with Paystack (`packages/billing`): FREE/PRO plans with monthly rehearsal and draft limits (402 PLAN_LIMIT), hosted checkout (HTTPS paystack.com only), cancellation, webhook verifying `Paystack-Signature` (t + v1, ±300 s) and legacy `X-Paystack-Signature`, idempotent per delivery; plan changes only through verified webhooks; SELF_HOSTED (no limits) when not configured. Migration 016.
  - Account data (`packages/account`): JSON export of every user-owned row without secrets, decrypted answers and CV files; deletion with password + typed confirmation, subscription stop, one transaction with deferred FK checks, tenant removal, CV file removal.
  - `/account` page for plan, usage, upgrade/cancel, export and deletion.
- Verification (local, Node 22.23.5): 159 tests, 158 pass, 0 fail, 1 pre-existing skip; tsc, project check and Chromium browser E2E (now covering the resume editor and account page) pass.
- Not verified: live Paystack test mode.

## 2026-12-04 — PR #18 (M4.3 worker process) rebased onto current main

- PR #18 was based on `8a2c07a` (before PRs #19–#26). Its net diff was replayed onto `main` at `dce5eb4`; its migration 013 collided with `013_prefill_rehearsals.sql` and was renumbered to `017_instant_apply_worker_queue.sql` (version 17). Doc conflicts resolved in favour of the accepted same-host worker architecture.
- The prefill rehearsal worker now follows the same split: production API processes only queue rehearsals; `pnpm worker` executes Instant Apply extraction and prefill rehearsals. Test mode keeps inline execution for the HTTP/browser harnesses.

## 2026-12-04 — PR A: API split and folder renames (no behaviour change)

- User agreed to three PRs: (A) structure, (B) Google sign-in + roles, (C) dashboard + admin CLI.
- PR A, branch `refactor/split-api-server`: `apps/api/src/server.ts` 1,229 → ~140 lines. Routes mechanically moved into `apps/api/src/routes/*.ts` (each returns `NEXT` when not theirs, so order and early returns are unchanged), HTTP helpers into `http/`, use-case helpers into `application/`, services into `composition.ts`, error mapping into `http/errors.ts`, pages into `pages/` (`instant-apply-pages.ts` removed). `packages/runtime` → `packages/composition`; saved answers moved from `browser-prefill` to new `packages/application-answers`.
- Layout and naming rules in `docs/architecture/code-layout.md`, enforced in `tests/architecture-boundaries.test.ts` (packages never import apps; routes never construct services; pages never import packages).
- Verification (local): 168 tests, 167 pass, 1 pre-existing skip; tsc, project check (69 files) and the Chromium browser E2E pass.

## 2026-12-04 — PR B: Google sign-in (OIDC + PKCE), roles, suspension, audit log

- Branch `feat/google-signin-roles`, stacked on PR A (#28). Library: openid-client v6 (panva, MIT, certified OpenID RP). Alternatives rejected: Arctic (deprecated), `@auth/core` (experimental), Better Auth (would replace the existing identity system).
- Migration 018: `users.role` (USER/ADMIN), `users.suspended_at`, `sessions.authenticated_at`, `oauth_identities` (sub + email only, no Google tokens), `oauth_login_states` (single use, 10 min), `admin_audit_log` (append-only, no FK so it survives deletion).
- Defences: PKCE S256, state bound to a Lax cookie (login CSRF), nonce, single-use state, allow-listed `returnTo`, `redirect_uri` from config not Host, session fixation reset. Pre-account takeover: linking to an unverified account clears its password and credentials.
- Roles read per request; `requireRole`/`requireAdmin` guards; extension tokens never carry a role. Suspension blocks every sign-in path and token. The last active admin cannot be removed.
- Found by the new integration test: migration 018 initially did not record its version, so a second start would have failed. Added `tests/migrations.test.ts` to guard all gated migrations.
- Verification (local, Node 22.23.5): 183 tests, 182 pass, 0 fail, 1 pre-existing skip (13 new Google/role tests incl. end-to-end against a local RS256 fake issuer through the real openid-client; 2 migration guards); tsc, project check and the Chromium browser E2E pass.
- Not verified: live Google OAuth client.

## 2026-12-04 — PR C: user dashboard and admin CLI

- Branch `feat/dashboard-admin-cli`, stacked on PR B (#29).
- `/dashboard` + `GET /api/v1/dashboard`: next actions (SUBMISSION_UNKNOWN → check by hand, NEEDS_USER_INPUT, BLOCKED, READY_FOR_REVIEW, resume gaps, no saved answers, near plan limit), plan/usage, resume completeness, applications by status, latest prefill run per session. Composed in `apps/api/src/application/dashboard.ts`; web session only.
- `apps/admin-cli` (`pnpm admin`): users list/show/role/suspend/unsuspend/set-plan/export/delete, sources health, audit. Direct DB access so bootstrap and recovery work without a web admin; every change audited as `cli:<os user>`.
- `packages/composition/src/account-runtime.ts`: billing + account-data wiring shared by API and CLI. `BillingService.setPlanByAdmin` (refused when billing off or a live Paystack subscription exists).
- `tests/support/start-api.ts` shared by integration tests.
- Verification (local, Node 22.23.5): 191 tests, 190 pass, 0 fail, 1 pre-existing skip (7 CLI, 1 dashboard integration); tsc, project check and the Chromium browser E2E (now including the dashboard with a real rehearsal row) pass.

## 2026-12-06 — Sign-up and email verification pages

- `/signup` (email, password ≥ 12, repeat; Google button when configured), `/verify-email` (reads `#token=` fragment, strips it from the address bar, verifies; otherwise resend form). Login page links to both.
- Verification email payload gains `link` = `${APP_ORIGIN}/verify-email#token=…` (fragment: never sent to servers, logs or Referer).
- Outside production, the pages show a "verify now" link built from the development token, so no curl is needed locally.
- Browser E2E now signs up and verifies through the UI (mismatched passwords, fragment-only token, token stripped, spent link offers resend). New `tests/signup-email.integration.test.ts` checks the emailed link through a fake gateway.
- Verification (local): 192 tests, 191 pass, 1 pre-existing skip; tsc, project check, Chromium E2E pass.
- Account enumeration fixed: `AuthService.signUp` returns CREATED / PENDING (fresh link, password untouched) / EXISTS (owner notice `jobpilot-account-exists`, max one per address per hour). `POST /auth/register` answers `202 { verificationRequired: true }` in every case, with no ids. Sign-up, resend and password-reset emails are sent after the response, so timing does not reveal account existence either (trade-off: failed sends are logged, not shown; resend covers it).
- Verification (local): 193 tests, 192 pass, 1 pre-existing skip; tsc, project check, Chromium E2E pass.

## 2026-12-06 — Production without a domain

- `deploy/compose.production.yml`: Caddy (automatic Let's Encrypt HTTPS for `<ip>.sslip.io`, or a bare IP with the `shortlived` profile) → API (port unpublished, `JOBPILOT_TRUST_PROXY=1`) + worker (Chromium, shm 1 GB). Read-only root, no capabilities, non-root, rotated logs.
- `deploy/init.sh` writes owner-only `deploy/.env.production`: sslip.io hostname from the public IP, generated data key and admin token, Gmail SMTP answers; never overwrites.
- Dockerfile `production` target: production deps only, Chromium, healthcheck; the development stage stays last so `docker compose up` is unchanged. Added `.dockerignore` (there was none, so `.env` and node_modules were sent to builds).
- Email: `packages/email` (templates + `SmtpEmailSender` via nodemailer MIT-0 + `WebhookEmailSender`). Production requires TLS. `/reset-password` page and "Forgot password?" link (reset emails previously had nowhere to go).
- Security fixes found by the production-mode test: the origin check only applied to signed-in requests, so login CSRF and cross-site sign-up/reset posts were possible. Now every browser POST with a foreign Origin is refused. Rate limits behind a proxy were global; `clientIp` trusts X-Forwarded-For only from private peers.
- Production now requires `JOBPILOT_DATA_ENCRYPTION_KEY`.
- CI job `production-image` builds and starts the image read-only in production mode (`/ready`, `/signup`, no dev token, admin CLI, Chromium, refuses to start without email). The sandbox could not pull container images.
- Verification (local): 204 tests, 203 pass, 1 pre-existing skip; tsc, project check, Chromium E2E (now including password reset); production-only install runs API and admin CLI.
- Not verified: real Let's Encrypt for sslip.io, real Gmail delivery, Chromium prefill in the container on Arm.

## 2026-12-06 — Theme in its own CSS files (plain CSS and Tailwind)

- `packages/theme/`: `tokens.css` (every color/radius/font as `--jp-*`), `jobpilot.css` (page styles, tokens only), `tailwind-theme.css` (`@theme inline` mapping → `bg-jp-accent` etc.), `tailwind.css` (full Tailwind), `tailwind-pages.css` (utilities only, no preflight, scans `apps/api/src/pages`).
- Served as `/assets/jobpilot.css?v=<hash>` (immutable for the current hash, ETag/304): tokens → `@layer components` page styles → `@layer utilities` Tailwind build (if `pnpm theme:build` ran) → `JOBPILOT_THEME_CSS` override un-layered (validated at startup: absolute, .css, ≤ 256 KB).
- CSP tightened from `style-src 'unsafe-inline'` to `style-src 'self'`; the three inline `style=` attributes became classes.
- Tailwind 4.3.5 (MIT) dev dependency; Docker `theme-build` stage compiles the pages build into the production image.
- Verification: screenshots of /login, /signup, /launch and /reset-password are byte-identical between main (inline CSS) and this branch; an override recolors the page; Tailwind compiles with token-backed utilities and opacity modifiers; browser E2E asserts the stylesheet loads under the strict CSP.

## 2026-12-06 — 325 job sources and a jobs page

- Terms research: Greenhouse Job Board API, Lever Postings API and Ashby posting API are public read APIs meant for showing jobs elsewhere. Himalayas, Jobicy and Arbeitnow allow use with attribution and link-back rules. Excluded: Remotive (terms forbid showing jobs to collect sign-ups), We Work Remotely (partner token), LinkedIn/Indeed/Glassdoor (forbid automated collection).
- `services/collector/jobpilot_collector/providers.py`: parsers for the six APIs (HTML to text, unix/ms/ISO dates, Himalayas applicationLink kept, http employer links fall back to the Greenhouse https page, long locations clipped). Runner: provider-aware, pagination within the request budget, every page host-checked.
- `collect_all.py`: registry loader (fails closed), pass with per-host spacing, silent cooldown skips, `--loop`, `--verify` (live check, no writes), `--discover` (which ATS a slug is on).
- Registry built from verification, not guesses: 335 candidates gave 165 real boards; discovery over 600 names found 163 more with jobs; deduplicated by employer → 325 sources (163 Greenhouse, 126 Ashby, 33 Lever, 3 aggregators), 308 with open jobs at check time.
- `.github/workflows/job-sources.yml`: live check on collector changes and weekly, report posted on the PR (the sandbox cannot reach artifact storage).
- `/jobs` page: search, location, remote only, source credit link, Check fit (score/band/missing terms), Save, Prepare application with the exact versioned consent statement (policyVersion 1) on a confirm click. Covered by the browser E2E.
- Production: Dockerfile `collector` target (python:3.12-slim, uid 1000) and a `collector` compose service (`--loop 900`, read-only, cap_drop ALL). CI builds it and verifies one live source from inside it.

## 2026-12-06 — Alerts for broken job sources

- Corrected an earlier claim: the weekly check only wrote a run summary and always passed, so nobody was alerted.
- Now: `jobpilot_collector.source_health` compares this week's live report with last week's (downloaded from the previous scheduled or manual run). A source failing in both weeks is confirmed. The workflow keeps one `job-sources` issue: it is opened or updated with per-source advice, and closed when the confirmed sources recover. First-time failures are listed as "watching". EMPTY boards never count. A manual `alert_test` input adds a non-existent board to prove the loop end to end.
- 8 unit tests in `tests/collector/test_source_health.py` (52 collector tests in total).

## 2026-12-06 — PR A: AI providers, duplicate removal, doctor, mark applied/failed

- `OpenAiCompatibleTextGenerator`: one adapter for OpenAI, Ollama, llama.cpp and any compatible server (Groq, OpenRouter, vLLM, LM Studio). JSON Schema converted from the prompts' Gemini dialect. Hosted providers need the data-use review; local or private servers do not. http is refused for remote hosts. A provider set but incomplete now stops startup instead of silently disabling AI.
- **Bug fixed:** the collector re-ran every migration file on each pass, so on an API-created database it crashed ("duplicate column name"). The production collector would have crash-looped. Now it only creates the schema for a brand-new database. A regression test opens an API-migrated database and was shown to fail on the old code.
- Duplicates: migration 019 adds `jobs.dedupe_key` (normalised company|title) and `dedupe_rank` (employer board 0, aggregator 1). The listing hides a job only when a different source has a better-ranked copy that also matches the filters.
- `pnpm doctor` (13 checks, fixes, `--network`). `pnpm admin applications list|mark` with `ApplicationService.recordOutcome` (a deliberate override, audited; settles SUBMISSION_UNKNOWN).

## 2026-12-06 — PR B: fit scores, saved searches, recommendations, queue

- Migration 020: `saved_searches` (max 10 per user, min_score 1–10 default 7), `job_scores` (PK user/tenant/job; profile_hash + job_hash decide reuse), `application_queue` (UNIQUE user/tenant/job; QUEUED→PREPARING→READY→APPROVED, or DISMISSED/FAILED).
- `packages/scoring`: `scoring.ts` is pure (profile, rules 0–100, JOB_FIT prompt and strict parser). `scoring-service.ts` holds passes, recommendations and the queue. `packages/composition/src/scoring-runtime.ts` is shared by the API, worker and CLI.
- Two-stage scoring: rules for every candidate; AI 1–10 for the best (rules ≥25), within `JOBPILOT_AI_SCORES_PER_USER_PER_DAY` (50) and the global LLM budget. A provider outage stops AI for the pass. With AI configured, only AI scores are queued; without it, estimates are queued and labelled.
- PREPARING follows the Instant Apply session (EXTRACTED→READY, FAILED→FAILED, CANCELLED→QUEUED); the sync runs on queue/counts reads.
- Worker: `JOBPILOT_RECOMMENDATIONS_INTERVAL_MINUTES` (360; 0 = off); one due user per check, only when idle.
- UI: Jobs → "Recommended for you" + "Save this search"; dashboard "Your queue" + next actions. CLI `admin recommendations run|list`. Doctor check added.
- Deferred to PR C: auto-prepare, parallel workers, daily prepare caps, bulk approve.

## 2026-12-06 — PR C: hands-off pipeline, parallel workers, bulk actions

- Migration 021: saved_searches gains auto_prepare / auto_fill (+ consent timestamps, `auto_consent_version` = `pipeline-1`, candidate_profile_id). application_queue gains prepared_at/prepared_by (USER|PIPELINE), fill_state (REQUESTED|UNSUPPORTED|NO_PROFILE|PLAN_LIMIT|ERROR), fill_requested_at, prefill_id.
- `PipelineService.advance(user)`: QUEUED→prepare (Instant Apply intake, key `queue:<job>:auto`) within JOBPILOT_AUTO_PREPARE_PER_USER_PER_DAY (20, shared with bulk prepare); READY→fill (select profile if none, billing check, prefill REHEARSAL with key `queue:<job>:fill`) within JOBPILOT_AUTO_FILL_PER_USER_PER_DAY (10). Never SUBMIT. PLAN_LIMIT pauses without marking; UNSUPPORTED marks once.
- Prefill `processPending(concurrency)` runs N Chrome lanes; claims order by the user's running count, then age (fair share).
- Worker rewritten as parallel loops: JOBPILOT_WORKER_CONCURRENCY extraction lanes (default 2), a browser loop (JOBPILOT_PREFILL_CONCURRENCY, default 1), and a scheduler (scoring + pipeline). `--once` runs phases in order, then exits.
- Fixed: an empty-profile scoring pass now sets last_run_at, so the worker does not pick the same user forever.
- API: PUT saved-searches/:id/automation, GET /api/v1/pipeline, POST /api/v1/queue/bulk (≤50, per-item results). UI: Automate panel per saved search; dashboard checkboxes + bulk buttons. CLI `admin pipeline run`. Doctor: caps, lanes, RAM check.

## 2026-12-06 — PR D: AI form filling (Ashby, any public form)

- New adapters `ashby-rehearsal` (jobs.ashbyhq.com/<org>/<uuid> → /application) and `generic-rehearsal` (any public HTTPS form; blocklist LinkedIn/Indeed/Glassdoor/Workday/ZipRecruiter/Monster). `resolvePrefillTarget(url, allowGeneric)`; known portals always use their own adapter. Migration 022 rebuilds prefill_rehearsals to widen the adapter CHECK (keeps mode/submit columns).
- Generic safety: `isPublicUrl` (validateJobUrl) before open, after redirect, before screenshot (`BrowserSession.currentUrl`). Generic never submits (rehearsal and service both refuse). Autopilot submit stays Greenhouse/Lever.
- Ashby: yes/no button groups listed as `radio` (never pressed); "Autofill from resume" uploads SKIPPED in planFields.
- `ai-field-map.ts`: one FIELD_MAP call per form for unmatched fields (labels/options + fact NAMES only); strict parse; suggestions re-planned through planFields; budgeted. Opt-in `JOBPILOT_PREFILL_AI_MAPPING=true`.
- Approved SCREENING_ANSWERS (same profile version) now become facts in server rehearsals; `parseScreeningContent` moved to packages/application-answers.
- Extension: jobs.ashbyhq.com added to optional host permissions. Registry lists all four adapters (test enforces parity with PREFILL_ADAPTERS).
- Bug caught by CI-equivalent run: unescaped regex backslashes inside the in-page template literal broke field listing; a parse guard test now covers both in-page scripts.

## 2026-12-06 — PR E: Workday through the extension

- Decision: Workday discovery NOT added. Official Recruiting APIs are tenant-scoped (OAuth/integration accounts); public career sites use an undocumented `/wday/cxs/` endpoint with no third-party terms. Recorded in docs/features/job-sources.md and workday.md.
- Workday filling only via the extension in the user's own Chrome, one step at a time; server/generic adapter keeps Workday blocked.
- fill-form.js: label includes `data-automation-id`; commits with blur/focusout; `jobpilotPageGuard()` skips any page with a visible password field (SIGN_IN) and equal-opportunity steps (EQUAL_OPPORTUNITY); counts Workday dropdowns/date pickers left (`needsYou`); `jobpilotIsWorkdayHost`.
- Side panel explains skipped pages, shows a per-step Workday hint, and offers the optional `*.myworkdayjobs.com` / `*.myworkdaysite.com` permission (the only wildcard hosts; test documents the exception).
- Dashboard queue: READY Workday jobs say "sign in and fill it with the extension".
- Tests: fill-form unit (host check, automation-id matching) + real-Chrome Workday-shaped steps (commit on blur, sign-in and disclosure pages untouched, nothing pressed).

## 2026-12-06 — PR F: form-fill accuracy

- Migration 023 `prefill_reviews` (rehearsal_id PK, wrong_fields_json = positions only). `FillAccuracyService`: review (owner, finished run, only filled fields), forUser, forOperators (sites shown only with ≥3 distinct users; rest folded; no ids/values). `summarize`: coverage = filledAndChecked/answerable; accuracy over reviewed runs only; AI accuracy separate.
- UI: "Wrong" boxes + Save review on the session page; dashboard card. API: PUT …/prefill-rehearsals/:id/review, GET /api/v1/accuracy, GET /api/v1/admin/accuracy. CLI `admin accuracy`.
- Live eval: `pnpm eval:forms` (--from-db N | --urls FILE, --ai, --generic, --score report.json), synthetic persona Testa Evalworth, never submits; core in packages/browser-prefill/src/fill-eval.ts. Workflow `form-eval` (PR paths + dispatch) posts summary comment, artifact 14 days, continue-on-error.
- Next planned (user asked): pay range + match score on job cards; chat to set saved search; warm-intro outreach (scope: contact named in posting or user-provided page only; no people search/email guessing/LinkedIn scraping).
- Found by the live eval: collector `_get` re-wrapped the already-decompressed streamed body with the original Content-Encoding header, so every real gzipped source failed (SOURCE_FETCH_FAILED); weekly verify used a different path and missed it. Fixed (encoding headers dropped; size limit on decompressed bytes) with a gzip regression test.

## 2026-12-07 — PR G: pay range and fit on job cards

- Collector `pay.py`: `structured()` (provider fields; intervals like "1 YEAR", "per-year-salary"; fortnightly → yearly; plausibility checks) and strict `parse_pay_text()` (currency + salary context required; funding/401k/revenue rejected; pay zones merged). Providers: Ashby includeCompensation=true (Salary summaryComponent, job-level or top-level), Lever salaryRange, Himalayas min/maxSalary, Jobicy salaryMin/Max (or annualSalary*). Greenhouse: text only (structured ranges need a per-job request).
- jobs.pay_min/max/currency/period/source: ensured by both writers; 024 records the version. Fixed latent 019 ordering bug (collector-first → duplicate column): API records 19 when dedupe_key already exists.
- ScoringService: extracted `scoreAndStore` (shared by runPass and `scoreJobs`), `profileFor`, read-only `cardScores` (valid stored score or unstored rules estimate). GET /api/v1/jobs adds `fit` + `fitStatus`; POST /api/v1/recommendations/score {jobIds ≤50}.
- Jobs page: fit badge in the title, pay line ("read from the description" for TEXT), "Score these with AI".

## 2026-12-07 — PR H: warm intro

- packages/outreach: `contacts.ts` (rules finder: "report to"/"hiring manager"/"contact" + Name, Title-then-Name, published emails minus privacy/noreply etc.; names need 2+ capitalised words; model reading via CONTACT_FIND verified verbatim; drafts via OUTREACH with template fallback, "[name]" placeholder, strict parse: greeting, 25-180 words, no links/addresses), `search.ts` (searxng|tavily|brave, titles/snippets only, never opens result pages), `outreach-service.ts`.
- Sources: POSTING, PAGE (public https via fetchPublicJobPage; LinkedIn/social/job boards blocked, paste text instead), SEARCH (result must mention the company; names/titles only, no emails), USER (manual).
- Migration 025: outreach_contacts / outreach_drafts tied to instant_apply_sessions (cascade) — no cross-application person profiles. Routes registered before instantApplyRoutes. Never sends: copy or mailto.
- Branch stacked on PR G (#44) — merge #44 first.
- User agreed (2026-12-07) that looking up the hiring manager via web search is legitimate with these guardrails.

## 2026-12-07 — PR I: search chat

- packages/search-chat: `chat.ts` (pure: prompt SEARCH_CHAT v1, `parseTurn` strict validation, `rulesTurn` fallback, `isSensitive` blocklist, `parseMoney`, `proposalFromMemory`), `search-chat-service.ts` (chats, messages with explicit `seq`, memory, save, purge).
- Migration 026: saved_searches + min_pay/pay_currency/include_unstated_pay/exclude_json; search_chats (expires_at = last message + retention), search_chat_messages (cascade), search_memory (kind whitelist, UNIQUE per user/kind/value).
- listJobs: yearly pay floor via `YEARLY_SQL` (same currency only; unknown pay/other currency kept unless includeUnstatedPay=false) + exclude words on title/company. GET /api/v1/jobs gets minPay/payCurrency/includeUnstatedPay/exclude.
- Decisions (user approved defaults 2026-12-07): history 30 days (JOBPILOT_SEARCH_CHAT_RETENTION_DAYS), memory only on explicit Yes, sensitive details never remembered, saved search only on Save. Model suggestions must be grounded in the user's words; pay numbers must appear in user text.
- Worker purges expired chats hourly. Account export/deletion cover the new tables automatically (user_id columns).
- UI /jobs/chat; script has no backslashes (test guards it).

## 2026-12-07 — PR J: monitoring, retention, .env.example audit

- packages/observability: `heartbeats.ts` (service_heartbeats; LoopTracker; outside pings only while all loops fresh), `status.ts` (per-module OK/DEGRADED/DOWN/OFF + queues intake/prefill/pipeline), `retention.ts` (cohorts, DAU/WAU/MAU; `user_activity_days` written once/user/day by the API; pipeline work and admins excluded; only completed weeks count), `metrics.ts` (prom-client; /metrics with JOBPILOT_METRICS_TOKEN, 404 when unset; module labels from fixed path map), `errors.ts` (@sentry/node, lazy, messages redacted by default; GlitchTip-compatible).
- Migration 027: service_heartbeats, user_activity_days. Collector (Python) records a heartbeat per pass + JOBPILOT_HEARTBEAT_URL_COLLECTOR; backup script records 'backup' + ping.
- Admin: GET /api/v1/admin/status (503 when DOWN), /api/v1/admin/retention; CLI `pnpm admin status|retention`; doctor "Monitoring".
- deploy/monitoring: Prometheus 3.13 LTS, Alertmanager 0.32 (Telegram/email generated by init.sh), Grafana 13.3 (dashboard built by scripts/monitoring/build-dashboard.py), node-exporter, Uptime Kuma 2 (profile). UIs on 127.0.0.1 (SSH tunnel). Caddy 404s /metrics. CI workflow `monitoring`: promtool check + rule unit tests, amtool, dashboard drift, compose config.
- Fixes found: worker shutdown took 26 s (30 s idle sleeps; Docker kills at 10 s) → AbortController sleeps, ~1.5 s. Empty `HOST=` in .env would bind all interfaces (`??` → `||` for HOST/PORT/DB path/CV dir/APP_ORIGIN default). .env.example was missing APP_ORIGIN, CV_STORAGE_DIR, JOBPILOT_DB_PATH etc.; rewritten with REQUIRED labels; tests/env-example.test.ts keeps it complete.
- Scaling decision (docs/operations/scaling.md): no LB/Redis yet; order = bigger server → more lanes → Postgres → 2nd API behind Caddy → remote workers → Redis only with evidence.

## 2026-12-07 — PR #47: draft open questions during a fill

- Gap closed: open-ended form questions ("Why do you want to join us?") no fact/saved answer/material covered stopped a fill as NEEDS_USER_INPUT; drafting needed the user to paste questions into the session page.
- `prefill-rehearsal.ts`: optional `draftAnswers` port, `isOpenQuestion()` (textarea, or text ending `?`/starting why/what/how/describe…; never SENSITIVE_QUESTION), `draftOpenQuestions()` runs last (one call, ≤10 questions). Drafts fill + read back, `source: AI_DRAFT {factKeys}`, `draftedByAi: true`. Drafts with no cited facts are dropped. Drafter failure = rules-only plan.
- Autopilot `maybeSubmit` refuses any form holding a filled AI draft, regardless of flags.
- `composition/open-question-drafter.ts`: gated by `JOBPILOT_PREFILL_AI_DRAFTS=true` + model + `assertCanGenerate(..., 'SCREENING_ANSWERS')`; evidence = confirmed session facts + resume; each batch saved as SCREENING_ANSWERS material (NEEDS_USER_REVIEW) with provenance before filling, so the per-job generation limit applies.
- Evidence: tests/draft-open-questions.test.ts (9 tests); full suite 299 pass / 1 skipped; tsc clean. Not yet: extension (fill-form.js) click-to-fill does not draft; live-model eval on real forms (`scripts/eval-forms.ts`) not run.

## 2026-12-07 — PR #49: one-click apply in the extension

- User asked for fewer extension buttons, everything in the background on one click.
- Panel now has one button (Apply with JobPilot); server URL, AI-draft switch and Disconnect live in a Settings <details>. popup.html and sidepanel.html share the markup.
- popup.js: permission prompt (server + all ATS optional hosts) and launchWebAuthFlow both start synchronously in the click; PKCE prepared on panel load. Then: probe frames → reuse session for same job (session storage) or capture+send (click = consent) → wait EXTRACTED → Lever/Ashby navigate to /apply or /application → quick-fill → jobpilotFill → optional drafts via quick-fill {draftOpenQuestions, questions} → jobpilotFillDrafts (orange outline) → report.
- New: apps/api/src/application/quick-fill.ts (buildFillFields shared with GET fill-data; auto-selects the only profile; drafting gated by JOBPILOT_PREFILL_AI_DRAFTS + generation preference + switch; grants SCREENING_ANSWERS consent ≤2/24h; sensitive questions dropped; material saved NEEDS_USER_REVIEW), scope instant_apply:quick_fill, apply-flow.js (pure helpers), settings.js (non-secret local switch; check-project guards it).
- Evidence: tests/extension-one-click.test.ts (incl. real-Chrome draft fill), tests/extension-quick-fill.integration.test.ts. Not tested: the full panel in a loaded unpacked extension (identity flow needs a real profile).

## 2026-12-07 — Audit: errors, unused code and packages

- Ran: tsc (app + scripts), noUnusedLocals/Parameters, full node suite, collector unittest, pyflakes, vulture, own import-graph audit from all entry points (knip could not be run here), markdown link check, dependency usage.
- Found and fixed: scripts/*.ts were outside tsconfig (doctor.ts had 7 type errors, now included); doctor's Chrome check imported chrome-launcher, which is not installed, so it always said "no Chrome" → PATH lookup mirroring Stagehand; 17 unused imports/locals (4 from PR #49); dead `isOutcomeProvider`, stale StoredUser/StoredSession in sqlite-store.ts; 2 pyflakes warnings.
- tsconfig now has noUnusedLocals + noUnusedParameters and includes scripts, so CI catches these.
- Kept on purpose: packages/automation (safety-policy registry, only tests use it; required by check-project), `requireRole` (documented shared guard, no caller yet), exports used only in their own file.
- No unreachable files, no unused npm or Python packages, no broken doc links.

## 2026-12-08 — PR K: CV virus scanning (clamd) and encrypted off-server backups

- Found: production fails closed on CV uploads but the image had no ClamAV → every production upload would fail. Also the old scan used execFileSync (blocked the API up to 15 s) and wrote the file before scanning.
- `packages/storage/src/virus-scanner.ts`: dependency-free clamd INSTREAM/PING client (npm `clamscan` unmaintained since 2024-10), clamscan fallback; `scannerFromEnv` (JOBPILOT_CLAMAV_HOST → clamd; production without it → clamscan; dev → none). CvStorageService scans before writing; infected/unavailable → nothing written. Status component `scanner`; doctor "Virus scanner".
- `deploy/clamav`: FROM clamav/clamav:1.5 + ConcurrentDatabaseReload no, StreamMaxLength/MaxFileSize 10M, MaxScanSize 40M (build fails if not applied). ClamAV docs: ≥3 GiB RAM recommended; Measured in CI: 955 MiB with signatures loaded; container capped at CLAMAV_MEMORY_LIMIT=2g → needs a 4 GB+ server.
- `deploy/backup`: restic 0.19.1 + sqlite; `backup.sh` loop|now|snapshots|next-run|drill|restore. One snapshot = SQLite online `.backup` (integrity-checked) + CV dir; keep 7d/4w/6m; weekly `check --read-data-subset=1/10`; heartbeat row + JOBPILOT_HEARTBEAT_URL_BACKUP. Runs as uid 1000, read-only FS, cap_drop ALL. Own env file deploy/.env.backup (storage keys never reach API/worker). Default target Cloudflare R2 (10 GB free, zero egress).
- CI `scanner-and-backups` (PR paths + weekly): EICAR detected via JobPilot's client against the real image; backup ×2, schedule, drill, restore, byte compare, missing-CV drill failure.
- PROJECT_STATUS.md sections 2, 2A, 5, 6, 9 rewritten (was stale since 2026-11-27).

## 2026-12-09 — PR L: privacy policy and terms

- packages/legal: content/privacy.md + terms.md (editable Markdown), src/markdown.ts (tiny escaping renderer: headings with anchors, lists, bold/italic, https/mailto/relative links only), src/legal.ts (operator from JOBPILOT_OPERATOR_NAME / JOBPILOT_PRIVACY_EMAIL / _ADDRESS / JOBPILOT_DPO_EMAIL / JOBPILOT_LEGAL_JURISDICTION; processors list built from live config; EEO-fill and auto-submit sentences follow JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS / _SUBMIT so documents never promise less automation than the server does). LEGAL_VERSION 2026-12-09.
- Routes /privacy, /terms (public). Footer links on every page; acceptance notice on sign-up and next to Continue with Google. Page modules stay import-free (architecture test): the route renders the content.
- Migration 028: users.terms_version, terms_accepted_at set at sign-up (email and Google). Not yet in the frozen PostgreSQL baseline (001–012) — add when porting.
- Claims checked against code: one strictly necessary cookie (jobpilot_session, 7 d, HttpOnly, SameSite=Strict); export JSON; delete removes files; cancel = non-renewing until period end; scrypt salted hashes; extension activeTab only (no content scripts); rate limits by IP 24 h; screenshots 7 d; chat 30 d; backups up to BACKUP_KEEP_MONTHLY.
- Research (DLA Piper summary of NDPA/GAID 2025): >200 data subjects in 6 months = controller of major importance → NDPC registration (₦10k/₦100k/₦250k tiers) + DPO; breach notice to NDPC within 72 h. Doctor "Privacy and terms" fails in production without operator name/contact. Not legal advice: lawyer review required.

## 2026-12-09 — PR M: security, accessibility and load checks

- Workflows: `security` (pnpm audit --prod high, pip-audit, gitleaks v8.30.1 full history with .gitleaks.toml test/example allowlist), `codeql` (js-ts, python, actions; security-extended; repo is public so free), Dependabot (npm, pip, docker, docker-compose, actions), `live-checks` (production image + 5,000 seeded jobs + verified account → ZAP baseline with .zap/rules.tsv, axe-core via @axe-core/playwright 4.14.1 + playwright 1.65.2, k6 1.7.0 30 VUs 1 min; thresholds <1% errors, p95 API 500 ms / pages 300 ms).
- `tests/tenant-isolation.integration.test.ts`: Ada creates everything, Ben hits every id-bearing route (ROUTES list — add new routes there); no 2xx, no Ada data, Ada's export unchanged. Mutation-checked. Found: GET warm-intro view answered another user's session with 200 [] → now 404 (OutreachService.view checks ownership; not via sessionJob, which also 404s before extraction).
- Admin CLI `users verify <email|id> --reason` (audit user.email.verify) — support + CI signed-in checks in production mode.
- axe findings fixed: search-chat log used <ol>/<li> under role=log (serious) → divs; resume skills textarea unlabeled (critical) → aria-labelledby/describedby.
- SSRF review: public-job-fetch.ts (https only, DNS pinned, all special IPv4 ranges, redirects re-checked) used by Instant Apply and warm-intro page reading; IPv4-only by design.
- Audits clean at time of PR (pnpm prod+dev, pip-audit).

## 2026-12-10 — PR N: owner setup wizard

- `deploy/setup.sh [all|legal|backups|pings|alerts|check]` (bash, like init.sh; every answer can be an env var; JOBPILOT_SETUP_NO_APPLY=1 writes only). Writes .env.production (operator details, worker/collector pings, metrics token, BACKUP_KEEP_MONTHLY), deploy/.env.backup (R2 repo s3:https://<acct>.r2.cloudflarestorage.com/<bucket>, keys, generated RESTIC_PASSWORD shown once + "type saved", BACKUP_TIME, backup ping), deploy/monitoring/.env (same metrics token, generated Grafana password, Telegram token validated via getMe, chat id auto-found via getUpdates, optional email reusing app SMTP) then runs monitoring/init.sh.
- Apply: compose up -d --build → wait /ready (node fetch inside api) → backup now → drill → monitoring up → test alert POSTed to Alertmanager /api/v2/alerts (JobPilotSetupTest, 5 min) → summary.
- set_env: replaces KEY= or "# KEY=" line, single-quotes values with spaces/#, refuses ' (names get ’), mode 600. get_env understands quotes (bug found: "#" inside quoted value was cut; test mutation-checked).
- Never rotates RESTIC_PASSWORD or the metrics token on re-runs; typed secrets never echoed.
- tests/setup-wizard.test.ts with docker/curl stand-ins: files/perms/quoting/idempotence, validation, apply order.

## 2026-12-10: Admin page (/admin)
- `apps/api/src/pages/admin.ts` + `/admin` in `routes/pages.ts`: read-only page with health, queues, heartbeats, users/retention cohorts, form-filling accuracy by portal, failing job sources, audit log. The page is a shell; data comes from `/api/v1/admin/*` (role checked per request). 403 hides the sections and says how an admin is made. Health refreshes every 60 s.
- Writes (role, suspend, plan, export, delete) stay CLI-only on purpose.
- Dashboard admin link now points to `/admin`. live-checks makes the check account an admin so axe scans `/admin` with data.
- Backup status hint now points to the backup container docs instead of the old script.
- Tests: `tests/admin-page.test.ts`.

## 2026-12-10: Matches per user + user simulation
- `packages/observability/src/matches.ts` (MatchStatsService): match = application_queue row created by a scoring pass (`saved_search_id IS NOT NULL OR status <> 'DISMISSED'`). Users = non-admin, not suspended; split searching / not searching. Median (headline), average, p90, zero count, ranges 0/1–4/5–19/20–49/50+.
- Exposed: `GET /api/v1/admin/matches?days`, `pnpm admin matches`, admin page section, Prometheus gauges.
- `scripts/sim/simulate-users.ts` (`pnpm sim:users`): temp DB, seeded RNG, synthetic jobs and users, real ScoringService.runPass with rules only. Docs: docs/operations/simulated-users.md.
- First-run findings (seed 42): median 0, 54% zero. Causes: empty/career-switch CVs; literal search words (finance ≠ financial); rules scoring is title-heavy, so same skills with a different title score 2–4/10, below the default 7. Not fixed yet; candidate fixes listed in the doc.

## 2026-12-10: Better matching (from the simulation)
- `packages/matching/src/roles.ts`: `stem` (light suffix stripper, min 4 letters), `ROLE_GROUPS` (titles meaning the same job), `roleGroups`, `titleSearchTerms` (stems + group titles, ≥4 letters, max 24, titles only), `titleSimilarity` (word-stem overlap; 0.8 when same group). Note: "accounting" deliberately not in finance (it stems to "account", matching Account Executive).
- Search (`ApiPersistence.listJobs`): query still matches title/company/description; expansions match titles only.
- Scoring profile gets `targets` (active saved-search queries) for the title half; hash includes targets only when present. PROFILE_EMPTY still means an empty CV (no AI spent on it). `profileFor` and `runPass` both use all active searches so hashes agree.
- `ScoringService.whyNoMatches` → NO_CV / FEW_RESULTS (<5 found) / BELOW_MINIMUM; dashboard next action `no-matches` (high).
- Simulation seed 42: median 0→48, zero 54%→25%, precision 99.1→99.6%, all zero-match users get a reason. Sim now reports precision (job ids end in their family) and zero reasons.
## 2026-12-10: PostHog session replay (opt-in)
- `apps/api/src/http/replay.ts`: `JOBPILOT_POSTHOG_KEY` (phc_…) + `JOBPILOT_POSTHOG_HOST` (default EU, https; http only for localhost). Serves `posthog-js/dist/array.full.no-external.js` (1.458.6) at `/assets/replay.js?v=hash`; CSP adds only connect-src host.
- Loader in layout (nonce): banner first; localStorage `jobpilot_replay` yes/no; skips /admin; maskAllInputs + maskTextSelector '*'; no autocapture/pageview/heatmaps/console; before_send allows only `$snapshot`/`$session_*` and re-checks consent (drops buffered data after No thanks).
- Legal: LEGAL_VERSION 2026-12-10; privacy placeholders {{trackers}} {{cookies}} {{replaySection}}; processor line when key set.
- Tests: replay-config (unit) and session-replay.browser.integration (Chrome + fake PostHog; unpacks gzipped snapshot fields; mutation-checked). Headless Chrome needs a desktop UA and navigator.webdriver=false or PostHog drops events as bot traffic.

## 2026-12-10: Match coach + usage guide
- `packages/scoring/src/match-coach.ts` (MatchCoach): worker sweep hourly (`match_coach_sweep` log). Suggest-only (user chose this over auto-adjust). LOWER_MINIMUM (smallest step with ≥1 unqueued scored job, floor 5), DROP_LOCATION / DROP_WORK_MODE (≥5 jobs, most gained). No suggestion for NO_CV. One open per user, one new per week, expires after 14 days. Accept → updateSearch + last_run_at NULL.
- Migration 029 `match_suggestions`. API: GET /api/v1/match-suggestions, POST …/{id}/accept|dismiss (in tenant sweep). Dashboard `suggestion` replaces the generic no-matches action. Admin matches report gains `coach` stats (page, CLI, API).
- Sim: coach offered 31 (29 lower minimum, 2 drop location); if all applied, zero 25% → 13%, precision unchanged.
- `docs/operations/admin-guide.md` rewritten as the usage guide: Developer (setup on Fedora, observe/performance, reliability, scale incl. coach), Admin, Customer, Agents (scorer, coach, pipeline, form filler, AI) + multi-tenancy.

## 2026-12-11 — Concurrent-users load test (`pnpm load:users`)

- Question: what happens with 5,000 simultaneous users. Measured on 2 vCPU, SQLite, 10k jobs: ceiling ~65–75 req/s; 500 users 14% failed, 1,000 users 66%, 5,000 users 85%.
- Cause: GET /api/v1/jobs does two full scans (LIKE on title/company/description + COUNT + dedupe NOT EXISTS) in synchronous better-sqlite3, blocking the event loop. FTS5 measured 16 ms → 1.7 ms.
- Added scripts/load/concurrent-users.ts (+ concurrent-lib.ts, tests/load-concurrent.test.ts, docs/operations/load-testing.md). Writes sessions only into simulator DBs (all users sim-N@sim.example), refuses NODE_ENV=production, removes its sessions, pins API/generator to separate cores with taskset.
- Not yet done: the search fixes (FTS5 index, short cache), per-user AI budget stored in the DB, moving form filling to the extension.

## 2026-12-11 — Indexed job search (migration 030)

- GET /api/v1/jobs: trigram FTS5 `job_search` (detail=none) narrows candidates, original LIKE still decides → identical results (300/300 on the 10k sim). Listing-order expression index, count capped at 1,000 for the page only (`countLimit`, "1,000+"), 30 s shared TtlCache of listings with in-flight sharing. Triggers keep the index current, re-indexing only on real text changes; FTS rows keyed by job_search_ids INTEGER PK (VACUUM-safe). Falls back to scanning when FTS5 trigram is missing (DatabasePort.jobSearchIndex).
- Planner hazard found: without sqlite_stat1, the new listing index made the duplicate check scan every job per job (O(n²), minutes). Fixed with `+d.active` in listJobs and ScoringService.recommendations; a test pins the plan.
- Load test, same machine: one API process ~65 → ~1,000 req/s. 5,000 users realistic pace: 99.9% failed → 0% (p50 3 ms, p95 54 ms). Fast pace limit ≈ 2,000 users.
- load:users fix: wait for the API to exit and use busy_timeout before removing sessions (cleanup failed under overload).

## 2026-12-12 — Remote apply: Telegram bot, MCP server, approved submit, Workable

- User asked: send job links from Telegram, JobPilot fills (Greenhouse, Lever, other ATS) and sends a review with a Submit button; an MCP server so assistants (and Gmail) can drive it.
- ADR-0003 approved submit: rehearsals store `plan_fingerprint` (labels/sources/value hashes, upload by file name); approving queues a SUBMIT run with `approved_from` + `approved_fingerprint` (migration 031 rebuild, CHECK keeps them paired); the run clicks only if its own fill matches. Allowed in APPROVAL_REQUIRED/AUTONOMOUS, never MANUAL; operator switches (JOBPILOT_AUTOPILOT_SUBMIT + adapter list) still gate; generic never submits; AI-drafted answers are never approved remotely; review ≤24 h, newest run, same form.
- `workable-rehearsal`: apply.workable.com/[account/]j/<code> → …/apply/ (URL shape checked against public listings 2026-12-12; no live form captured yet).
- packages/remote-apply: channel-agnostic lifecycle RECEIVED→EXTRACTING→FILLING→REVIEW→SUBMITTING→SUBMITTED|SUBMISSION_UNKNOWN (+NEEDS_YOU, EMAIL_APPLY, SKIPPED, FAILED), conditional UPDATEs, 20 links/user/hour, dedupe of open links, 2 h stall close (never during submit), crash between queuing a submit and saving its id is recovered by idempotency key (mutation-checked). Email postings: address only when the text around it is about applying; Gmail compose link, never a send (no Gmail tokens).
- packages/telegram: thin fetch Bot API client (token never in errors), link codes (10 chars, hashed, 10 min, single use, private chats only, one chat per account), inbox keyed by update_id (webhook only stores; payload cleared when handled, rows purged after 1 day; 5 attempts), bot (plain text only), notifier (at-least-once, 429 → next pass, 403/400 → drop). Webhook POST /api/v1/telegram/webhook (secret header, constant-time); dev uses long polling in the worker. `pnpm telegram:webhook set|info|delete`.
- Personal access tokens (api_tokens, jp_pat_ + 32 bytes, SHA-256, ≤10 active, 1–365 days, revoked on password reset/suspension; suspension also removes the Telegram link). Closed allowlist apps/api/src/http/api-token-scopes.ts (job search + request API); refused with a browser Origin; 120/min. readBearerToken now accepts the jp_pat_ prefix.
- apps/mcp: stdio JSON-RPC MCP server (protocols 2025-06-18/2025-03-26/2024-11-05), tools search_jobs, apply_to_job, get_application (+screenshot), list_applications, approve_submission (destructiveHint), skip_application. Official SDK not used (would add express/hono etc.); move to it for a remote HTTP+OAuth server.
- /account: Telegram link/unlink and access tokens. Privacy policy lists Telegram as a processor when configured (LEGAL_VERSION 2026-12-12).
- Evidence: tests/remote-apply.test.ts (12), tests/telegram.test.ts (8), tests/mcp-server.test.ts (4, incl. a real MCP process against a real API), tests/remote-apply-api.integration.test.ts (3); tenant-isolation sweep covers the new id routes. Full suite 390 pass / 1 skipped; tsc clean; check-project passes.
- Not done: live bot smoke test; Workable fixtures and confirmation page; extension host permission for apply.workable.com; remote (HTTP + OAuth) MCP for claude.ai connectors.

## 2026-12-12 — All public ATS: fill and approved submit; SmartRecruiters feed

- User asked: every job board should fill and submit after approval, except sign-in sites (extension only).
- packages/browser-prefill/src/ats-portals.ts: one table of portals (hosts or one-label tenant subdomains, posting → form path, evidence documented/observed, optional confirmation signals). New adapters: smartrecruiters, recruitee, teamtailor, bamboohr, breezy, jazzhr, personio, jobvite (+ Lever EU host). Registry entries generated from the table, all DISABLED. Migration 031 (unmerged, edited in place) now checks adapter_id GLOB '[a-z]*-rehearsal', so new portals need no table rebuild.
- URL shapes researched 2026-12-12: Teamtailor (/applications/new) and Personio (/job/<id>) documented by the vendor; SmartRecruiters (?oga=true, one-click form), Recruitee (/c/new), BambooHR, Breezy (/apply), JazzHR (applytojob.com/apply/<code>), Jobvite (/job/<id>/apply) from public postings. None checked against a live form yet.
- Generic approved submit (ADR-0003 §5a): generic-rehearsal can submit only from an approved review, never autopilot, with strict button rules (no Next/Continue, no "Step n of m", no password field, page still public). Confirmation wording must be new: submitForm records the page text before the click (pageTextBefore) and classifySubmission ignores wording that was already there (found: "Thank you for your interest" is common on postings). Confirmation paths gained success/thankyou/thank_you.
- Generic blocklist adds icims.com, taleo.net, successfactors (sign-in portals → extension).
- Collector: smartrecruiters provider (documented Posting API, limit=100, no description, case-sensitive ids) and --discover support; registry provider block, no sources yet. Not collected: Personio (documented XML, needs XML parsing in the runner), Breezy/BambooHR (undocumented JSON), Recruitee (help says token needed), Teamtailor (key needed).
- Evidence: tests/ats-portals.test.ts (5; every portal must have a URL case), tests/generic-submit.browser.integration.test.ts (4, real Chrome: one POST + SUBMITTED; pre-existing wording → UNKNOWN; multi-step/sign-in never clicked; no approval or non-public page → nothing sent), Python collector 72 OK.

## 2026-12-12 — Smart navigation, AI answers in approved submits, Personio and opt-in boards, portals on by default

- User asked: answer site questions, approve or auto-submit, walk pages with smart page detection, activate every portal, add Personio and the remaining boards, try real postings.
- Live sites are unreachable from the sandbox (proxy refuses job hosts) and no user computer was attached, so live runs are documented for the user's machine (remote-apply.md §3c); nothing was submitted to any employer.
- Bug fixed: autopilotFlagsFromEnv only ever accepted greenhouse/lever in JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS (tests injected flags directly), so listing Workable/generic earlier did nothing. Now every adapter id; test via env parsing.
- stagehand-navigate.ts: openApplication (single Apply link loaded, or single non-submit Apply button clicked) and nextStep (single Next/Continue, not submit-ish text). Guard cancels native submit (submit event + form.submit) until submitForm lifts it. Confirmation after a nav click → SUBMISSION_UNKNOWN ("may have sent"). Unfinished walks are NEEDS_USER_INPUT with planFingerprint null. Max 6 pages. Landing address re-checked (offSite for LinkedIn etc.).
- Found in real Chrome: stale data-jobpilot-ref / -nav / -submit tags from earlier steps pointed at hidden fields (email went into the hidden name field; read-back caught it). Every tagging script now clears old tags first.
- Found: `return promise` inside try/finally closed the browser before the screenshot finished (unhandled "Stagehand closed"). Now `return await`.
- AI answers: remote view shows drafted Q/A (SCREENING_ANSWERS materials created during the run); approve() approves them; fingerprint no longer hashes `source`, so the approved-answer refill matches. JOBPILOT_AUTOPILOT_SUBMIT_AI_ANSWERS (off) lets Autonomous autopilot send unread drafts; legal text follows.
- Collector: personio (documented XML; DTD/ENTITY refused before ElementTree; subdomain-scoped hosts), breezy/bamboohr/recruitee providers built but provider-disabled with "Not reviewed" basis. Subdomain slugs must be DNS labels. Runner parses via providers.parse_payload; bad body → FEED_INVALID. Sources: SmartRecruiters Visa, BoschGroup, Wise; Personio 1komma5grad, chrono24, circus (from public listings; run collect:verify).
- .env.example now enables every fill adapter, AI drafts, submit (approved; autopilot for Autonomous users) on every portal, navigation on. eval:forms covers all portals with navigate:'entry'.
- Evidence: tests/smart-navigation.browser.integration.test.ts (6, real Chrome), AI-answer remote test, tests/collector/test_company_boards.py (8).

## 2026-12-13 — live check of form links; unreviewed boards enabled
- Read-only WebFetch of live postings (sandbox can't run a browser against job sites). Personio form is /job/<id>/apply, not the posting page: adapter fixed, evidence now 'observed'. Recruitee /o/x/c/new, JazzHR posting page, Workable /apply confirmed as forms; Breezy and Jobvite /apply confirmed as the Apply link targets. SmartRecruiters (expired posting), Teamtailor, BambooHR need a real browser: pnpm eval:forms --from-db 24.
- Chris accepted the legal basis for Breezy, BambooHR, Recruitee: providers enabled, basis text records it, sources bold / agbl / bunq added (feeds answered). 334 sources.

## 2026-12-13 — unfamiliar sites; live portal check
- No live browser reachable (Claude in Chrome offline, no connected computer, sandbox proxy blocks job sites). Built and fixture-tested instead.
- Generic adapter: embedded known-portal iframe (Greenhouse /embed/job_app?for&token → /<board>/jobs/<id>) is opened as that portal (one distinct, enabled only); captions from nearby div/span when no label/aria; radio/checkbox labels carry their question; role=combobox typeaheads pick an option only on a single unambiguous match (stagehand-options.ts holds the click), unchosen typed text reads back as empty.
- In-page scripts exported as IN_PAGE_SCRIPTS; syntax test checks the finished strings.
- eval:forms --every-portal [N]: N postings per portal + PASS/FAIL/STOPPED/NOT TESTED table (portalVerdicts in fill-eval.ts). Chris runs it on Fedora and sends the table back.

## 2026-12-11 — Shared AI budget in the database (migration 033; 031 before merging with #78)

- Before: DailyCallBudget was in memory, 200/day per process and per feature instance, reset on restart, no per-user share.
- Now: CallBudget interface (async consume(scope) → OK | USER_LIMIT | DAILY_LIMIT, standing(userId), usage()). DatabaseCallBudget (packages/persistence/src/ai-call-budget.ts) keeps ai_call_usage(day, scope: all | user:<id> | purpose:<P>), checks the user's share then the total in one transaction, rolls back on refusal, prunes after 35 days. aiFromEnv(store) in composition gives every runtime the shared budget; DailyCallBudget stays for tests/admin CLI.
- JOBPILOT_LLM_DAILY_CALLS_PER_USER (default 100, "none" = off). Users see why AI is paused: aiToday on /api/v1/jobs and /recommendations, notice on the jobs page, USER_SHARE reason in scoring, budget-specific draft warnings. /admin ai component shows all-process usage by purpose.
- Evidence: two processes calling at once split 25+25 with limit 50 (exactly the limit); restart keeps the count.

## 2026-12-13 — PR #77 review fixes (migrations 034, 035)

- Next/Apply clicks: NETWORK_HOLD_SCRIPT (addInitScript) refuses fetch/XHR/WebSocket sends while a click is followed; if the page tried, the walk stops and planFingerprint is null. Multi-page reviews stack one screenshot per page (joinScreenshots).
- Approving: session or linked Telegram only; access tokens and support access are refused; approve_submission removed from MCP. /instant-apply/sessions/:id has the Submit button. Telegram offers Submit only when the card shows the picture and all AI answers; pictures go as files (sendDocument).
- Agent `assistant` gates access tokens. Password reset removes the Telegram link. Same form is never submitted twice, even from a new session. .env.example submits off.

## 2026-12-13 — Fill and submit on every source (PR #79)

- Reaching the form: invisible hCaptcha frames no longer stop Lever; board pages that redirect to the employer fall back to the Greenhouse embed (`direct` in ats-portals.ts) or continue on the employer's site as generic; full-page bot checks (Cloudflare, DataDome) are named instead of "no form found".
- Choices: LIST_FIELDS_SCRIPT returns one field per question with `options`; pressChoices/chooseOption answer it from saved answers. Category defaults never tick boxes or answer "without sponsorship" questions (categorizeQuestion returns null).
- The application page has "Your answers" and Submit (prefill-rehearsals accepts approvedFrom). Answers to one sensitive question are encrypted too.
- Greenhouse jobs: apply_url is the board page, source_url the employer's.
- Evidence: 42 live postings (made-up applicant, never submitted); submit proven on fixtures only.

## 2026-12-14 — options matched by meaning (job type, workplace, reach, country)
- Chris: JobPilot is for global, remote and local roles; full-time, part-time, contract. Added option-meanings.ts: phrase groups per kind (longest phrase first, negation and two-group options mean nothing, hybrid wins in workplace), countries via Intl.DisplayNames + aliases (codes only in capitals). pickOption uses it on raw option text; select-from-profile now uses pickOption (was exact). Extension copy kept in step; parity test also caught the extension missing the "Austin, United States" rule (fixed).
## 2026-12-14 — embedded portal forms: Ashby, Lever, Workable checked
- Vendor docs: Ashby embeds an iframe jobs.ashbyhq.com/<org>/<job>?embed=js (already resolved on main); Lever and Workable widgets only link out (Apply-link following covers them); Workable iframes only on custom domains (not handled).
- Added pendingEmbeds(): before the frame exists, build candidates from ?gh_jid + Greenhouse job_board script, and ?ashby_jid / data-jid + Ashby base URL. Re-checked by resolveAtsTarget; hostile ids refused. 3 real-Chrome tests; mutation check fails them.

## 2026-12-14 — Bring your own AI key (migration 037)
- Chris chose server-side own keys (option B) over keys kept in the extension: one place, works for web, extension, Telegram, MCP and the worker.
- `packages/own-ai/src/own-ai-service.ts`: OwnAiKeyService (fixed provider list + operator JOBPILOT_OWN_AI_EXTRA_PROVIDERS, never user URLs; test call before save; SecretBox enc bound to tenant+user; last4 only; REJECTED on 401/403), OwnKeyCallBudget (`own:<userId>` in ai_call_usage, JOBPILOT_OWN_AI_DAILY_CALLS default 1000), RejectionWatchingGenerator.
- `GeneratorConfig.forUser` + `aiFor(config, userId)`; every call site (drafting, screening, scoring x2, search chat, outreach x2, field map, page check, aiToday, status page) resolves once per call. `withOwnKeys` keeps the config non-null without a platform model. No cache, so changes apply at once in API and worker.
- `GenerationUnavailableError.status` carries the provider's HTTP status.
- Routes GET/PUT/DELETE /api/v1/own-ai (session only, rate-limited saves, refused in support access); account page section; privacy processor line; LEGAL_VERSION 2026-12-14; export hides api_key columns; deletion removes own: usage; data-key:rotate covers own keys.
- Tests: tests/own-ai.test.ts (10), tests/own-ai-api.integration.test.ts (2, mutation-checked: dropping aiFor in search chat fails it), support-access and legal tests extended.
- Not verified: live calls to OpenAI, Gemini, Groq, OpenRouter with real keys (sandbox has no provider access). Example model names on the page are hints; the save test is the real check.

## 2026-12-14 — Step chooser (migration 038)

- `packages/step-chooser` picks a button only when the fixed rules find no single one, from a list code already made safe. Agent id `navigator`, 50 picks a day.
- It runs on the key saved under "Your own AI key" (`ownKeyConfig`), never on the platform model. The first version had its own `decision_keys` table, Account section and a Jev adapter: replaced before release so users save one key. Jev was left out because it only picks from options and cannot write drafts.
- Migration 036 is skipped on purpose: local databases that ran the first version recorded it. 039 is source suggestions; new migrations start at 040.
- Extension Fill and continue, then LinkedIn fill, are the next parts of docs/superpowers/specs/2026-12-14-*.

## 2026-12-14 — Pasted links become job sources (migration 039)

- boardFromJobUrl (packages/contracts/src/job-board-link.ts) maps a pasted link to a board: Greenhouse (incl. embed ?for=), Lever US/EU, Ashby, SmartRecruiters (case kept), Personio .de, Breezy, BambooHR, Recruitee. Other https sites → host only. LinkedIn/Indeed/Glassdoor (any country), Workday, social and short links → never suggested.
- SourceSuggestions (packages/persistence/src/source-suggestions.ts): job_source_suggestions keyed by board or host; no user, tenant or full URL stored. Called after a new intake (/launch, extension) and a new remote-apply request (Telegram, MCP); suggestQuietly never fails the request. Cap 5,000 rows; NOT_FOUND/FAILED re-checked only when pasted again after 30 days.
- Collector (suggestions.py): each full pass checks up to 10 due suggestions, most-pasted first, one feed request each; ADDED boards built by build_source (shared with load_registry) and collected with the registry. Providers with "auto_add_suggestions": false (Breezy, BambooHR, Recruitee) → NEEDS_REVIEW, never fetched until approved. A rejection during a check wins.
- Admin: pnpm admin sources suggestions | approve <key> | reject <key> (audited; rejecting an ADDED source disables it and hides its jobs).
- Correction to an earlier chat answer: Workday links cannot become sources (no third-party terms, reviewed 2026-12-06).

## 2026-12-14 — extension: Fill and continue, Submit on tap, EEO from saved answers
- Chris chose (over the morning's approved design): extension presses employer Submit only on his tap in the panel after review; EEO pages filled from his saved answers (server sends them only with sensitive defaults + encryption key).
- fill-form.js: jobpilotSteps/Press/RequiredLeft/Signature/Confirmation, jobpilotBlockingGuard. apply-flow.js decideStep (pure). popup.js split into prepare/fillPage; continueFlow; submitReviewed re-checks page, presses once, never retries.
- Real-Chrome 4-page fixture test; mutation checks on the no-Next-beside-Submit rule and the EEO guard fail the tests.

## 2026-12-16 — CV files: DOC/DOCX → PDF (migration 040)
- Chris asked for PDF, DOC and DOCX uploads converted to PDF for download and job applications.
- Converter: Gotenberg 9 (MIT, LibreOffice) in its own container on an `internal: true` network, only the API joins it; Chromium routes and webhooks off; API sends only the file, renamed cv.docx/cv.doc. `packages/storage/src/document-converter.ts`.
- `CvStorageService`: type from browser or file name (`cvMimeType`), DOC signature = OLE2 + WordDocument stream; scan original → convert → check %PDF- ≤ 15 MB → scan PDF → store both; `read(…, 'pdf'|'original')`; `copyForUpload` prefers the PDF. Production refuses Word without a converter; development stores it without a PDF copy.
- Route GET /api/v1/profile/cv/:id/download (?format=original); upload/list/delete UI on /resume (there was no CV upload UI before). Status component `converter`, doctor check, env JOBPILOT_GOTENBERG_URL / GOTENBERG_MEMORY_LIMIT, Postgres baseline columns.
- Also: account email failures log only the error type; guard test fails if any app log line passes `.message`.
- Not verified: a real Gotenberg container (no Docker daemon in the sandbox). Check conversion and `read_only` during the production rehearsal.

## 2026-12-16 — Fill the resume from a CV (rules only), on top of PR #101
- Chris chose rules-only parsing (no AI) and "CV fills the profile": review screen, fill don't overwrite, edits survive re-imports.
- `packages/cv-import`: extract-core (unpdf/pdf.js lines with two-column detection; Mammoth for DOCX; DOC via PDF copy), extract-lines (worker thread, 256 MB, 15 s), parse-cv (headings incl. compound ones, header contacts, entries by dates and bullets, job/school/degree words, skills groups, certs, languages; always passes parseResume), merge (basics keep|fill|replace; lists keep|add|replace; identity per section; skills merge keywords), cv-import-service (preview saves nothing; apply re-parses and puts with the reviewed version).
- Routes POST /api/v1/resume/import/preview|apply; review panel on /resume. Deps: unpdf 3.1 (MIT), mammoth 1.13 (BSD-2). OpenResume is AGPL-3.0: approach only, no code.
- Target is the JSON Resume (one per user), not candidate profiles.
- Not handled: scanned CVs (no OCR), non-English headings.

## 2026-12-16 — Tailored CV and cover letter for every application (no button)
- Chris: no extra CTAs; use the uploaded CV data and profile data to make a CV and cover letter for each job, and apply with them automatically.
- `packages/tailoring/src/tailor.ts`: rules only, never adds claims. Relevance from job title/description/requirements (stop words, tech names kept, light stemming); bullets ordered and trimmed per role (min 2), relevant skills first, top-3 projects; header gaps filled from confirmed profile facts (never sensitive answers). Plain PDF `<Name> CV.pdf`; cover letter from summary + two strongest bullets + matching skills. Deterministic (approved-submit fingerprint).
- `packages/composition/src/tailored-materials.ts`: source = saved resume, else the uploaded CV read on the fly only if clean; else null (uploaded file attached). Used in prefill-runtime loadInputs (all server fills), the extension's cover letter (quick-fill buildFillFields) and GET …/application-files/cv.pdf|cover-letter.txt; links on the job page. Approved cover letter wins. JOBPILOT_TAILORED_APPLICATIONS=false turns it off.
- Not done: the extension still does not attach files; no AI rewording.


## 2026-12-26 — Search: other spellings (TERM_GROUPS) and an AI title group

- packages/matching/src/roles.ts: TERM_GROUPS (true equivalents: k8s/kubernetes, postgres/postgresql, nodejs/node.js, ci cd/continuous integration, llm/large language model, ...) and searchSynonyms(query): rewrites the search with each other spelling, longest phrase first, max 12. Plain words < 4 letters are never searched for (substring false matches) but still trigger their group; distinctive short forms (k8s, c#, .net) are. Two-word product names kept whole (react native, aws lambda). Rewrites the search already finds are skipped.
- listJobs matches rewrites in title + description (title groups stay title-only) and adds them to the trigram prefilter, so index and scan still agree (tests/job-search-index.test.ts).
- New ROLE_GROUPS.ai (AI/LLM/GenAI/ML/NLP engineer); "qa tester", "qa analyst" added to qa.
- sim:users (seed 42): precision 99.6% before and after, match counts unchanged (the simulated jobs use neither abbreviations nor AI titles: no regression, no measured gain).

## 2026-12-26 — Hybrid search (optional): sqlite-vec + local or Ollama embeddings (migration 046)

- packages/vector-search: embedder.ts (LocalEmbedder = transformers.js optional dep, all-MiniLM-L6-v2 q8, cache .data/models; OpenAiCompatibleEmbedder for Ollama /v1/embeddings; nomic/e5 prefixes; vectorSearchFromEnv, off by default), vector-index.ts (sqlite-vec vec0 cosine table created at runtime; job_embeddings keyed by own vec_rowid; model/dims in job_vector_meta, a different model wipes and rebuilds, also when nothing is waiting), similar-jobs.ts (nearest 100 ≥ min similarity → listJobs({similarIds}) keeps every filter and dedupe, removes word matches; query vector cached 10 min, failures not cached).
- listJobs: similarIds mode (ids IN + NOT word match; no FTS prefilter). /api/v1/jobs: data[].matchReason (wordMatchReason: SEARCH/SPELLING/TITLE), and when enabled similar[] + similarStatus OK|UNAVAILABLE on page 1. Model failure never breaks word results.
- Worker loop "vectors": 32 per batch, prune closed jobs, 5-min backoff on errors. pnpm vectors:check (model sanity + counts).
- Install notes: onnxruntime-node (in onlyBuiltDependencies) downloads from api.nuget.org on install; blocked in the cloud workspace, fine on Fedora/Docker (bookworm, glibc). Real model untested in the workspace (huggingface.co blocked); tests use a concept stand-in model.

## 2026-12-26 — Draft-quality eval (pnpm eval:drafts)

- packages/generation/src/draft-eval-cases.ts: 3 fictional personas, 30 cases (17 ANSWER with facts + mention groups + mustNotSay, 7 SKIP, 6 SENSITIVE). draft-eval.ts: rules-only scoreCase (cite 30, mention 30, numbers 15, length 10, voice 15; SKIP 100/60/0; SENSITIVE 100/0), hard failures = sensitive drafted or mustNotSay hit; modelDrafter (real generateScreeningAnswers; NO_GROUNDED_CONTENT → blank answers), templateDrafter (all facts linked), optional modelJudge (separate 1-5 ratings), compareWithBaseline (drop > tolerance or new hard failure). draft-eval-fakes.ts: scripted careful/careless models for --self-test.
- Own DailyCallBudget per run (never the app's shared budget). Exit 1 on hard failure or regression, 2 when --drafter model has no model.
- Results: careful 96.7 / careless 50.8 (7 hard) / templates 66.5 (47% coverage). Findings: SENSITIVE_QUESTION's \brate\b blocks "rate your SQL" (kept as case switcher/sql, not changed without the user); templates miss word forms ("test" vs "tests").
- 2026-12-27 fix: SENSITIVE_QUESTION exempts "rate" only as a verb on both sides (after start/punctuation/you/please/to/and AND before your/the/each/how/on a scale/from N): "rate your SQL" is a skill question; "your rate on C2C" stays pay (tests/sensitive-question.test.ts). Eval: careful 100, careless 50.8 (8 hard).

## 2026-12-28 — CV check (Resume → CV check, /api/v1/cv-check)

- packages/ats-cv-check: check.ts (rules-only 100-point score: Impact 34, Brevity 22, Style 20, Sections 14, Soft skills 10; levelOf ENTRY/MID/SENIOR adapts targets; every Issue has path + edit link via editLink), relevancy.ts (posting split by headings/wording into REQUIRED ×3 / PREFERRED ×1 / MENTIONED ×1.5 over vocabulary.ts SKILLS; TERM_GROUPS spellings; whole-word with "." in the lookbehind, plurals; "go" never a variant; 80% skills + 20% titleSimilarity), ats.ts (compareRead: name/email/phone/titles/employers/years/skills/headings/unplaced share, plus the parsed text), cv-check-service.ts.
- CvImportService.readForCheck returns lines and never throws NOTHING_FOUND. Routes: GET /api/v1/cv-check, GET /api/v1/cv-check/job?jobId|sessionId, POST /api/v1/cv-check/ats {cvId?} (20/h). Page /resume/check (new Resume tab) and "Check my CV for this job" on Jobs. Editor entries get ids work-N/education-N/projects-N and open from the URL hash.
- AutoFix (AI rewrite, user approves) is the follow-up PR.
- AutoFix (follow-up PR): packages/ats-cv-check/src/autofix.ts (targetAt/withText for work|projects.N.highlights.M and basics.summary; addsNothing: meaningful words ⊆ original ∪ answer (∪ CV text for the summary), first word may be a STRONG verb, verb forms matched via base()/IRREGULAR, numbers never added/changed/lost; rulesFix; aiFix with budget DRAFTING, purpose TAILORED_CV) and autofix-service.ts (propose: AI only with generation preference on + model + calls left, else RULES with a note; apply: only if original text and resume version still match). Routes POST /api/v1/cv-check/autofix (60/h) and /autofix/apply. Page: Fix it → editable proposal, optional detail, Rewrite / Accept / Discard; outcome in the page status line.

## 2026-12-28 — Default country (JOBPILOT_DEFAULT_COUNTRY, default NG)

- ScoringDeps.defaultCountry; ScoringService.home() and runPass use #homeFrom: resume country, else the default, else none. Covers matching, recommendations' area filter, Autopilot's placeMatches, match coach and the "home" shown on Searches. readDefaultCountry (scoring-runtime): unset/'' → NG, 'none' → null, else a known 2-letter code or start-up error. Direct ScoringService constructions (tests) keep no default.
- tests/default-country.test.ts: no-country resume → Nigeria, Africa, EMEA, worldwide, plain Remote match; US, UK, Kenya do not; KE resume wins; none = no limit.

## 2026-12-28 — Full-journey test (pnpm test:journey)

- tests/full-journey.browser.integration.test.ts + tests/support/journey-site.ts: fake employer on 127.0.0.1 (JobPilot-format feed, JSON-LD job pages, Lever-style /apply forms, /thanks). Real Python collector CLI (JOBPILOT_ALLOW_LOOPBACK_HTTP=1, terms URL required), createScoringService (rules, no AI), createPipelineService, InstantApplyService with real extractJobPostingFromHtml, createPrefillRuntime with real Chrome via redirectingSession (https://jobs.lever.co ↔ local). Two runs: with the user (both fills READY_FOR_REVIEW, approved submit → SUBMITTED, second approval refused) and Autopilot ("Remote - Nigeria" SUBMITTED once; plain "Remote" = UNCLEAR → filled and waits; second tick sends nothing). "Remote - US" excluded by country matching (#143), pastry by words. ~8 s.
- App change: createPrefillRuntime(store, env, overrides = {}) with optional openSession / isPublicUrl (tests only; no env switch).
- Mutation check: removing places[index] === 'YES' from the pipeline, or serving the wrong job page, fails the test.
- Fix found by it: writeCoverLetter named the role twice for two points from one job; now "There, I also …".

## 2026-12-28 — ats-cv-check name and the overview card

- packages/cv-check renamed packages/ats-cv-check (user's name). Overview card #cv-card in pages/dashboard.ts + dashboard.client.ts showCvScore(): GET /api/v1/cv-check after the dashboard loads, only if resume.exists; top 3 checks by points lost, first issue's edit link; hidden on failure. Shortcut "CV check" → /resume/check.

## 2026-12-28 — Word and PDF download of the resume

- GET /api/v1/resume/export?format=docx|pdf (json default unchanged), 60/h; renderBaseCv(resume) in tailoring/tailor.ts (shared with the CV check ATS read); cvFileName ASCII "Name-CV.ext". Buttons on /resume (Copy of your resume) and /resume/check. toPdf winAnsi now keeps base letters for non-Latin-1 (ọ→o, Ṣ→S), drops leftover tone marks, ₦→"NGN "; still "?" where no base letter. Test: tests/cv-download.integration.test.ts.

## 2027-01-01 — performance: measure first

- pnpm load:signin (scripts/load/signin-surge.ts + surge-lib.ts): N real logins, X-Forwarded-For per user (JOBPILOT_TRUST_PROXY=1) or --same-ip, bystanders on /health, event-loop lag from /metrics. pnpm load:pipeline (pipeline-throughput.ts + stand-in-model.ts): copy of sim db, chosen users due, worker in normal mode vs a stand-in OpenAI-compatible server with latency/max-parallel. Baseline in docs/operations/load-testing.md. Found: worker --once scoring lanes race on usersDue (held+1) and quit → 1 lane.
- Event loop: packages/identity/src/password-hash.ts PasswordHasher (crypto.scrypt, concurrency JOBPILOT_PASSWORD_CHECKS_AT_ONCE, waiting JOBPILOT_PASSWORD_CHECKS_WAITING → IdentityError BUSY → 503 Retry-After 3, checked before rate limits via auth.passwordChecksFull). Limits per address + per hashed email in apps/api/src/http/sign-in-limits.ts. login/signup pages retry 503 up to 12×. CV storage request paths use fs/promises. UV_THREADPOOL_SIZE=8 in Dockerfile. Alert JobPilotEventLoopBlocked (+ promtool test). docs/features/accounts.md.
- Worker roles: packages/observability/src/worker-roles.ts (pages, ai, browser, scheduler; JOBPILOT_WORKER_ROLES; heartbeat "worker" or "worker:a+b"). Migration 047 widens service_heartbeats CHECK. status.ts: worker DOWN when a role has no live process; metric process="worker" = age of least recently covered role. compose.production: worker (pages,scheduler), worker-ai, worker-browser (shm, mem_limit). Fixed readThresholds: unset values were returned in minutes as seconds (3 s worker threshold). docs/operations/worker-roles.md.
- AI answer cache: packages/generation/src/answer-cache.ts (AnswerCache, CACHEABLE PAGE_KIND shared, FIELD_MAP shared, JOB_FIT per user; key = sha256 of scope/model/request; single-flight; check before store; migration 048 ai_answer_cache with user_id). answerCacheFor(store) in composition/ai-runtime.ts, used by scoring-runtime, prefill-runtime field mapper, worker page judge; worker purges hourly. PassResult.aiReused. JOBPILOT_AI_CACHE=off, JOBPILOT_AI_CACHE_DAYS.
- Orchestration: migration 049 (priority on prefill_rehearsals and instant_apply_outbox, queue_turns with served_seq, prefill_rehearsals_turn_idx, scoring_claims). packages/persistence/src/fair-turns.ts turnOrder/recordTurn/priorityOf/readTenantFairShare (JOBPILOT_TENANT_FAIR_SHARE=2, soft). Prefill and intake claim in two steps (whose turn, then their next job). ScoringService.claimDue/releaseClaim (30 min lease, 5 min hold on failure) replace the worker's in-memory scoringHeld; fixes --once race. load:pipeline --processes N --once. docs/operations/orchestration.md.

## 2027-01-01 — PostgreSQL + pgvector as the production database (ADR-0005)

- Full schema: packages/persistence/postgres/001_schema.sql = SQLite after 049 (74 tables, extensions vector + pg_trgm, trigram indexes on jobs, agent starter rows, versions 1–49). Later migrations: same number in migrations/ (SQLite) and postgres/ (PG); tests/postgres-schema-parity.test.ts enforces it.
- openDatabase(env) (packages/persistence/src/open-database.ts): DATABASE_URL → PG; JOBPILOT_DATABASE=sqlite forces SQLite; production without DATABASE_URL refuses to start. JOBPILOT_DB_POOL_SIZE (default 10).
- PostgresDatabase: int8/numeric as Number, booleans as 0/1, one parameter number per use, SERIALIZABLE with retry (40001/40P01), migrate under advisory lock 74797. Vector index: pgvector job_vectors + HNSW cosine (≤2000 dims).
- Tests: JOBPILOT_TEST_POSTGRES + pnpm test:postgres [--browser]; each test clones template jobpilot_test_template (lock 74798). tests/support/test-db.ts gives tests one neutral SQL helper.
- Ops: pnpm db:up|down|reset (podman or docker), pnpm db:copy-to-postgres (one transaction, row counts checked), backup uses pg_dump + drill into a scratch DB. Docs: docs/operations/postgres.md.

## 2027-01-01 — load tests on PostgreSQL

- load:signin and load:pipeline take --database-url (scripts/load/load-database.ts; the pipeline copies with CREATE DATABASE … TEMPLATE). Results in docs/operations/load-testing.md#on-postgresql: same as SQLite within noise, PostgreSQL 3–7% faster with 32 AI calls in flight. The bottlenecks are password checks per core and AI latency, not the database.
- CI for PostgreSQL: production-image and live-checks start a pgvector container; postgres-integration installs the CV reader's Python packages, and the test runner removes DATABASE_URL so tests that start their own SQLite API stay on SQLite.

## 2027-01-01 — Opportunities (scholarships, grants, fellowships), PR 1

- /opportunities page, packages/opportunities (page-reader.ts rules only, opportunity-service.ts), routes/opportunities.ts, migration 050 on both databases. Shared listings (user_id NULL) come only from admins; a user's paste is private (user_id set, so export and deletion cover it).
- Never drafts, fills or submits for an opportunity: tests/opportunities.test.ts checks the package imports nothing that writes, and that no route does. The AI rule is stored per listing (BANNED/DISCLOSE/ALLOWED/NOT_STATED); NOT_STATED is shown as "assume not allowed".
- Open = deadline >= today (UTC) or rolling. An unknown deadline is never saved.
- Nav: Settings group (Account, Automation, Log out) at the bottom, Admin above it; Opportunities after Find jobs; phone bottom bar unchanged. Closing soon card on the Overview.
- PR 2: eligibility match, weekly plan, re-check page.

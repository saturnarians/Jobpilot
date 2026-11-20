# JobPilot Project Memory

Last updated: 2026-11-20 (platform PRD and execution preference/consent persistence)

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


## Current position at a glance

- **Latest local commit:** `6f79d7b fix: harden readiness and email delivery retries`. GitHub remote has not been pushed or verified.

- **Phase 0:** Complete for local development; foundation, lifecycle state machine, API health, project checks, and tests exist.
- **Phase 1:** Implementation complete; local tests pass. Production verification is still blocked by dependency installation and live email/ClamAV/provider checks.
- **Phase 2:** Core collector, job APIs, retention/freshness handling, and source health visibility implemented. **Phase exit remains blocked** because no real source has approved terms for JobPilot's exact listing/sign-up model. No third-party source is enabled.
- **Phase 3:** Deterministic explainable matching and provenance-aware draft generation implemented, persisted, and covered by tests. This is a baseline, not an LLM/recruiter-quality claim.
- **Phase 4:** Safe user-guided preparation flow implemented with explicit consent and audit event. No ATS adapter can automatically fill or submit an application.
- **Phase 5:** Operational runbook, PostgreSQL migration plan, local backup/restore check, and smoke-load script added. **Production release gate remains blocked.**
- **Working checkout:** `/mnt/data/jobpilot-git-work` (cloned from the previously committed Git bundle, then updated with this continuation).
- **Original snapshot directory:** `/mnt/data/jobpilot` contains documentation only; use the full checkout for further code changes.
- **Package manager:** pnpm 10.18.3 is declared. pnpm/lockfile generation and `better-sqlite3` installation were blocked previously by npm registry DNS (`EAI_AGAIN registry.npmjs.org`).
- **Runtime:** Node.js 22.16.0, Python 3.13.5, HTTPX 0.28.1, global TypeScript compiler 5.8.3.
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

## Verification evidence (latest run)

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

1. **Package install/lockfile:** install pnpm and dependencies from a clean checkout when registry access works; generate and commit `pnpm-lock.yaml`; run `pnpm install --frozen-lockfile` and `pnpm test:all`.
2. **Supported SQLite driver:** install `better-sqlite3` and rerun tests against it; current tests use the built-in SQLite fallback.
3. **Live email provider:** verify delivery, retry semantics, domain authentication, suppression, monitoring, and error behavior.
4. **Live ClamAV:** test maintained signatures with known clean/infected fixtures and verify production fail-closed behavior.
5. **Production cookie/CSRF smoke:** verify Secure cookie, `APP_ORIGIN`, reverse proxy behavior, renewal/logout, and production startup with the supported driver.
6. **Real permitted source:** obtain written permission for a source whose terms allow JobPilot's exact use; record attribution, listing display model, caching/retention, quotas, and commercial use; test the live schema. Do not turn on a source before approval.
7. **Production persistence/storage:** implement and test PostgreSQL adapter/migrations, durable worker/queue, private object storage, and distributed rate limits before multi-instance deployment.
8. **Production backup/restore:** test provider-managed DB and object storage backups, encryption/access policy, retention, RPO/RTO, and rollback.
9. **Security and quality:** dependency/license scan, external security review, accessibility review, data deletion/export and retention verification, and representative load/failure tests.
10. **Release governance:** define evidence-based SLOs and complete a human launch review. No launch authorization or SLO claim exists yet.

## Next actions

1. Resolve or bypass the package registry outage using an approved network environment; install pnpm/dependencies and generate the lockfile.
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

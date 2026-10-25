# JobPilot Implementation Phases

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

**Production verification remains partially blocked:** Corepack cannot download pnpm because npm registry DNS returns `EAI_AGAIN`. `better-sqlite3` is not installed; Node's experimental SQLite fallback was used. The real email provider and ClamAV service are not configured. See `memory.md` for each gate and evidence. Phase 1 implementation is complete, but do not mark production verification complete until these external gates pass.

Exit criteria for full production verification:
- [blocked] Install and test with the supported `better-sqlite3` driver.
- [pass on fallback only] Auth, application persistence, and tenant isolation tests pass on Node built-in SQLite.
- [pass with mock; live gate blocked] CV scanner failure behavior is safe; validate with real ClamAV and known clean/infected test files.
- [pass with mock; live gate blocked] Email webhook contract is verified; validate real-provider delivery, retries, domain authentication, and monitoring.
- [not run] Production-mode startup, Secure-cookie behavior, and `APP_ORIGIN` checks require the supported driver and deployment-like environment.
- For multi-instance production, move to PostgreSQL and private object storage before public launch.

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
- PostgreSQL migration plan documenting required persistence abstraction, constraints, transaction behavior, cutover, and private object storage migration.
- Source health endpoint, source quota/retention metadata, rate-limit guards, and disabled-by-default external sources.
- `/health` liveness and `/ready` database-readiness endpoints; API bind host is configurable, with loopback as the development default and a container-compatible production default.
- Email webhook delivery has a five-second request timeout, one bounded retry for transient network/5xx failures, and a stable idempotency key for compatible providers; integration test covers 503-then-202.
- GitHub Actions CI workflow runs Node/Python tests, type checking, and structure checks. It currently uses `--no-frozen-lockfile` because no lockfile could be generated in the offline sandbox; this is a temporary bootstrap, not reproducible-install closure.
- Smoke-load script with configurable concurrency/request count and latency percentiles; it reports measurements without claiming an SLO.

Blocked before production:
- PostgreSQL adapter/migrations, durable queue/worker, and private object storage are not implemented. Current SQLite/local CV storage is single-node only.
- pnpm install/lockfile and `better-sqlite3` driver verification are blocked by npm registry DNS in the sandbox. DNS lookup and HTTPS access to `registry.npmjs.org` were retried on 2026-10-14 and failed with `Could not resolve host`; do not hand-write a lockfile.
- Real email delivery, real ClamAV scanning, production Secure-cookie/CSRF checks, remote backup durability/restore objectives, accessibility, external security review, and representative load tests remain unverified. The retry/timeout behavior is covered only against a local mock webhook.
- No production SLO or launch approval is claimed. Follow `docs/operations/production-runbook.md` and `docs/operations/postgres-migration-plan.md`.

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
- [blocked] Publish source tree and create the first remote commit: shell network cannot resolve `github.com`, and the current GitHub connector has no direct transfer bridge from this local filesystem. Local transfer commit `6661619` exists; no remote commit has been created.
- [blocked] Run CI on GitHub and verify the remote commit before marking the project shipped.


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
6. **Production and scale:** managed PostgreSQL, private object storage, real email, malware scanning, secrets, backups, observability, load/security tests, privacy/retention and deployment gates.

This strategy sequence does not replace the detailed phase exit criteria above. No phase is complete without recorded evidence. The current product does not yet have an enabled automatic-submission adapter, and the repository is not approved for public production.

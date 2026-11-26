# JobPilot

JobPilot is a safety-first job discovery and application-preparation platform for Nigeria and global remote roles. **Current status and remaining work:** see [`docs/PROJECT_STATUS.md`](./docs/PROJECT_STATUS.md) before planning or contributing. It is being built in explicit phases. The local slice includes account identity, tenant isolation, profile facts, private CV storage, persistent application tracking, and feed-first job discovery, explainable matching, provenance-aware draft materials, and user-guided application preparation.

## Requirements

- Node.js 24 or 26 (both supported LTS lines; CI tests both). The test fallback uses Node's built-in TypeScript stripping and experimental `node:sqlite`.
- pnpm 10.18.3 as declared in `package.json`.
- The supported `better-sqlite3` driver is declared as a production dependency. Production startup refuses to use the experimental built-in SQLite fallback.

## Run locally

```bash
pnpm install
cp .env.example .env # reference template; export values separately (no dotenv loader is included)
pnpm dev
```

The API listens on `http://127.0.0.1:3000`. It binds to loopback by default in development; production defaults to `0.0.0.0` for container networking and must sit behind a correctly configured reverse proxy/firewall. Set `HOST` explicitly if needed. `GET /health` is liveness; `GET /ready` checks database readiness.

For this sandbox, npm registry DNS was unavailable, so the dependency could not be installed. Tests therefore ran against Node's built-in SQLite fallback. Do not treat that as verification of the production driver.

## Instant Apply URL launcher (IA-1 implementation; verification pending)\n\n- Open `/login` to sign in with an existing verified JobPilot account.\n- Open `/launch` or `/launch?url=<percent-encoded-job-url>` to start a preview.\n- The launcher requires explicit consent before processing a public HTTPS job page.\n- `POST /api/v1/instant-apply/intakes` accepts `{ "sourceUrl": "https://careers.example/jobs/123", "consent": { "processJobPage": true, "policyVersion": "1" } }` and a required `Idempotency-Key` header. It returns `202` only after the tenant-scoped session and durable SQLite outbox row commit.\n- `GET /api/v1/instant-apply/sessions/:sessionId` returns the owner-scoped session and normalized extracted job fields. The review page is `/instant-apply/sessions/:sessionId`.\n- `POST /api/v1/instant-apply/sessions/:sessionId/retry` retries a failed extraction; `/cancel` cancels pending work.\n- Extraction prefers schema.org `JobPosting` JSON-LD, then falls back to page metadata. It is bounded to 1 MB, 8 seconds and three redirects. Only public HTTPS hostnames on port 443 are allowed; DNS A records are checked and pinned for each connection.\n- This is a single-node SQLite worker slice, not the final horizontally scaled queue. The Chrome extension, PostgreSQL adapter, production queue, browser-rendered extraction and ATS automation are not included.\n\n## Phase 1 endpoints

- `POST /api/v1/auth/register` — creates a user and tenant; sends a verification token through the configured email webhook. In development, the one-time token is returned in the response.
- `POST /api/v1/auth/verify-email` — consumes the one-time verification token.
- `POST /api/v1/auth/verification/resend` — generic verification resend response; rate limited.
- `POST /api/v1/auth/login` — requires a verified email and sets an HttpOnly session cookie.
- `POST /api/v1/auth/password-reset/request` — generic response regardless of whether the email exists.
- `POST /api/v1/auth/password-reset/confirm` — resets the password and revokes all sessions.
- `POST /api/v1/auth/renew` — rotates a valid session token.
- `POST /api/v1/auth/logout` and `GET /api/v1/auth/me`.
- `GET/POST /api/v1/profile/facts` — facts are scoped by user and tenant; every edit resets `verified` to false.
- `GET/POST /api/v1/profile/cv` and `DELETE /api/v1/profile/cv/:id` — private local storage, PDF/DOCX validation, 5 MiB limit, and fail-closed ClamAV scanning in production.
- `GET /api/v1/applications`, `POST /api/v1/applications`, `GET /api/v1/applications/:id`, and `PATCH /api/v1/applications/:id/status` — database-persisted, tenant-scoped application records for authenticated users; idempotency is persisted and scoped by user + tenant.
- `GET /api/v1/jobs?query=&location=&workMode=&limit=&offset=` and `GET /api/v1/jobs/:id` — searchable, paginated job records with source attribution.
- `POST /api/v1/jobs/:id/match` — explainable baseline match score using only explicit profile facts and preferences.
- `POST /api/v1/jobs/:id/draft-materials`, `GET /api/v1/materials`, `PATCH /api/v1/materials/:id/review` — draft cover letters with claim provenance and mandatory user review.
- `POST /api/v1/jobs/:id/prepare` — requires explicit consent, creates/reuses an application record, audits preparation, and returns an employer URL for the user to open themselves. It never submits the application.
- `GET /api/v1/admin/job-sources/health` — requires a signed-in account plus `x-admin-token` matching `JOBPILOT_ADMIN_TOKEN`; do not expose the token in browser code.
- `POST /api/v1/jobs/:id/save`, `GET /api/v1/jobs/saved`, `PATCH /api/v1/jobs/:id/save`, and `DELETE /api/v1/jobs/:id/save` — tenant-scoped saved-job tracking.

## Configuration

Copy `.env.example` and set values through the environment. Never commit secrets. Production requires:

- `APP_ORIGIN` — exact HTTPS origin used for CSRF validation.
- `EMAIL_DELIVERY_URL` and `EMAIL_DELIVERY_TOKEN` — webhook accepting `{ to, template, token, expiresAt }` and returning a successful HTTP status.
- `CV_STORAGE_DIR` — absolute private path outside the web root.
- Installed `better-sqlite3` and `clamscan` executable.
- `NODE_ENV=production`; this disables `x-dev-user-id` and enables Secure cookies.

The local SQLite adapter is single-node oriented. For replicated/serverless deployment, use PostgreSQL and private object storage before launch. See [`docs/phase1-security-review.md`](./docs/phase1-security-review.md).

## Phase 2 job collection worker

The first collector is a Python HTTPX JSON-feed adapter. It is opt-in and requires a documented permission basis, attribution, and exact hostname allowlist. It will not follow redirects; it disables sources on 401/403 and respects `Retry-After` cooldowns on 429. No third-party source is enabled by default.

```bash
python3 -m venv .venv
. .venv/bin/activate
pip install -r services/collector/requirements.txt
PYTHONPATH=services/collector python -m unittest discover -s tests/collector -v
```

Set `JOBPILOT_FEED_URL`, `JOBPILOT_FEED_SOURCE_ID`, `JOBPILOT_FEED_ALLOWED_HOSTS`, `JOBPILOT_FEED_PERMISSION_BASIS`, `JOBPILOT_FEED_TERMS_URL`, `JOBPILOT_FEED_TERMS_REVIEWED_AT`, `JOBPILOT_FEED_ATTRIBUTION`, and `JOBPILOT_SOURCE_ENABLED=true` before running `PYTHONPATH=services/collector python -m jobpilot_collector.cli`. Use the same `JOBPILOT_DB_PATH` as the API for the local single-node setup. See [`docs/job-collection-engine.md`](./docs/job-collection-engine.md).

Crawl4AI, Scrapling, and CloakBrowser are not installed or integrated; they remain optional and require source-specific justification and compatibility/policy checks. No source is activated without written permission/terms review. See [`docs/operations/source-review-remotive.md`](./docs/operations/source-review-remotive.md) for an example of a source deliberately not activated.

## Test and check

```bash
pnpm test
pnpm test:collector
pnpm typecheck
pnpm check
```

`pnpm test:all` combines Node tests, Python collector tests, and TypeScript checking. In this sandbox, the npm registry is unreachable, but Python HTTPX, pytest, and a global TypeScript compiler are available, so those checks can be run directly.

When pnpm cannot be installed due to sandbox network limits:

```bash
node --experimental-strip-types --test
node scripts/check-project.mjs
PYTHONPATH=services/collector python3 -m unittest discover -s tests/collector -v
tsc --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck --allowImportingTsExtensions --typeRoots /opt/nvm/versions/node/v22.16.0/lib/node_modules/ts-node/node_modules/@types
```

The sandbox uses Node's built-in SQLite fallback because registry DNS prevents installation of `better-sqlite3`. Email webhook contract behavior and ClamAV fail-closed behavior are covered with local mocks; neither a real email provider nor a real ClamAV scanner has been validated. The local SQLite backup/restore check can be run with `pnpm backup:check -- ./.data/jobpilot.sqlite /secure/path/backup.sqlite`; it does not prove production durability. See [`docs/operations/production-runbook.md`](./docs/operations/production-runbook.md) and [`docs/operations/postgres-migration-plan.md`](./docs/operations/postgres-migration-plan.md).

## Project plan

- [`docs/PROJECT_STATUS.md`](./docs/PROJECT_STATUS.md) — authoritative consolidated status, blockers, release posture and recommended work order.
- [`PHASES.md`](./PHASES.md) — phase goals and exit criteria.
- [`SECURITY.md`](./SECURITY.md) — reporting guidance and current deployment constraints.
- [GitHub Actions CI](./.github/workflows/ci.yml) — automated gates; uses the committed lockfile and frozen dependency installation.
- [`memory.md`](./memory.md) — append-only verified work, tests, blockers, and handoff history.
- [`docs/`](./docs/) — PRD, architecture, schema, database, automation safety, and collection-engine plan.

Do not implement application automation outside documented and authorized workflows. Do not use stealth or fingerprint manipulation to defeat access controls, bypass CAPTCHAs, or reverse-engineer private ATS endpoints.

## Application confirmation mode (CLI)

Final application confirmation is **required by default**. From the repository root:

```bash
pnpm jobpilot settings get require-application-confirmation
pnpm jobpilot settings set require-application-confirmation true
pnpm jobpilot settings set auto-submit true
pnpm jobpilot settings set auto-submit false
```

`auto-submit=true` is an explicit preference, not a blanket permission. It cannot override adapter authorization, source policy, platform-required confirmation, missing/uncertain candidate facts, or a human-verification challenge. At present, the registered `manual-web` adapter does not support submission, so opting in does not enable automatic submissions. Local CLI preferences live in `.jobpilot/settings.json` (git-ignored); `JOBPILOT_REQUIRE_APPLICATION_CONFIRMATION` takes precedence. The future UI should persist this preference per authenticated user using the shared settings contract.

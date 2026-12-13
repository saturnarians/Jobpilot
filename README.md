# JobPilot

JobPilot is a safety-first job discovery and application platform for Nigeria-first candidates and eligible global remote roles. Its product strategy is trusted automation on specifically supported portals, with explicit pre-authorization and strict safety gates. Its north-star metric is **interviews earned per 100 applications**, not application volume. **Current status and remaining work:** see [`docs/PROJECT_STATUS.md`](./docs/PROJECT_STATUS.md) before planning or contributing. See [Product Strategy](docs/product-strategy.md) and [Marketing Strategy](docs/marketing-strategy.md). These are strategic decisions, not a claim that automated submission is already available. The current implementation includes account identity, tenant isolation, profile facts, private CV storage, persistent application tracking, feed-first job discovery, explainable matching, provenance-aware draft materials, and user-guided application preparation.

## Deploy to production (no domain needed)

One server, Docker, a Gmail App Password: `./deploy/init.sh`, then
`docker compose -f deploy/compose.production.yml --env-file deploy/.env.production up -d --build`.
HTTPS is set up automatically for an `<your-ip>.sslip.io` hostname. Full guide: docs/operations/deploy-without-domain.md.

## Docker demo (recommended first run)
- [Running JobPilot: users, admins, adding an admin, multi-tenancy](docs/operations/admin-guide.md)
- [Owner setup wizard: legal details, backups, alive-checks, alerts](docs/operations/setup-wizard.md)

The repository includes a local Docker Compose stack, a contract-only email webhook mock, and clearly labeled synthetic job fixtures. It requires no real job-board credentials, email provider, or LLM. It never submits applications.

```bash
docker compose up --build -d
docker compose --profile demo run --rm seed-demo
curl http://127.0.0.1:3000/health
curl http://127.0.0.1:3000/ready
curl 'http://127.0.0.1:3000/api/v1/jobs?limit=10'
```

See [`docs/local-development.md`](./docs/local-development.md) for account verification, mock boundaries, reset commands, and production limitations. Demo application links are placeholders; do not submit personal information to them.

## Requirements

- Node.js 24 or 26 (both supported LTS lines; CI tests both). The test fallback uses Node's built-in TypeScript stripping and experimental `node:sqlite`.
- pnpm 10.18.3 as declared in `package.json`.
- The supported `better-sqlite3` driver is declared as a production dependency. Production startup refuses to use the experimental built-in SQLite fallback.

## Run locally

Step-by-step, from first install to a production rehearsal with real email: docs/operations/run-locally.md.

```bash
pnpm install
cp .env.example .env # read automatically by pnpm dev, pnpm dev:worker and pnpm admin
pnpm dev
# In a second terminal, start the separate worker (job extraction and prefill rehearsals):
pnpm dev:worker
```

The API listens on `http://127.0.0.1:3000`. It binds to loopback by default in development; production defaults to `0.0.0.0` for container networking and must sit behind a correctly configured reverse proxy/firewall. Set `HOST` explicitly if needed. `GET /health` is liveness; `GET /ready` checks database readiness.

The supported local setup uses the committed pnpm lockfile and native `better-sqlite3` driver. Run the same frozen install and checks used by CI before submitting changes.

## Apply from Telegram or an AI assistant (remote apply)

- **Telegram bot:** send a job link; JobPilot fills the form on its server and sends the review back with **Submit** and **Skip** buttons. Nothing is submitted until you tap Submit, and only if a fresh fill matches what you reviewed ([ADR-0003](docs/adr/0003-approved-submit-from-review.md)). Local development needs no public URL (the worker long-polls Telegram).
- **MCP server** (`pnpm mcp`, runs on your computer): Claude Desktop, Claude Code or Cursor can search jobs, send links, and show you the filled form. They cannot submit; you do that in JobPilot or Telegram. Authenticates with a personal access token from `/account`, limited to job search and the request API.
- **Email postings** get a ready Gmail draft link; JobPilot never stores Gmail logins.
- Portals: Greenhouse, Lever, Ashby, Workable, plus any public form through the AI-assisted generic adapter (fill only). Setup, security and limits: [docs/features/remote-apply.md](docs/features/remote-apply.md).

## Instant Apply URL launcher and Chrome extension (IA-1/IA-2)

- Open `/login` to sign in with an existing verified JobPilot account.
- Open `/launch` or `/launch?url=<percent-encoded-job-url>` to start a preview.
- The launcher requires explicit consent before processing a public HTTPS job page.
- `POST /api/v1/instant-apply/intakes` accepts a source URL and versioned consent, plus a required `Idempotency-Key` header. It returns `202` only after the tenant-scoped session and durable SQLite outbox row commit.
- `GET /api/v1/instant-apply/sessions/:sessionId` returns the owner-scoped session and normalized extracted job fields. The review page is `/instant-apply/sessions/:sessionId`.
- `POST /api/v1/instant-apply/sessions/:sessionId/retry` retries a failed extraction; `/cancel` cancels pending work.
- Extraction prefers schema.org `JobPosting` JSON-LD, then falls back to page metadata. Retrieval is bounded to 1 MB, 8 seconds and three redirects. Only public HTTPS hostnames on port 443 are allowed; DNS A records are checked and pinned for each connection.
- The Chrome extension is implemented in `apps/extension` (Manifest V3) and uses the same authenticated intake/session lifecycle. Load it unpacked in Chrome for local testing; see [`apps/extension/README.md`](./apps/extension/README.md). Production API processes only enqueue work; run `pnpm worker` as a separate process on the same host with the same `JOBPILOT_DB_PATH`. The SQLite file must remain on local durable storage and must never be shared across hosts or API replicas. The worker uses leases, bounded retries and a terminal dead-letter state. PostgreSQL, multi-host workers, browser-rendered extraction and ATS automation are not included.
- Run `pnpm test:network` for the blocking hermetic HTTPS adapter acceptance suite. The separate public-page staging probes are non-blocking and configured through `JOBPILOT_STAGING_PROBE_URLS`; see [the network acceptance plan](./docs/instant-apply-network-acceptance.md).
- IA-1/IA-2 automated Node 24/26 and Chromium browser checks pass on main. A manual Chrome unpacked-extension smoke test is still required. The extension currently allows local JobPilot origins only; production distribution requires reviewed origin/permission configuration.

## Phase 1 endpoints

- `POST /api/v1/auth/register` — always answers `202 { verificationRequired: true }`, so it cannot be used to check which emails have accounts. A new email gets a verification link. An existing unverified account gets a fresh link (its password is not changed). A verified account's owner gets a `jobpilot-account-exists` notice. In development, the one-time token is returned for the first two cases.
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
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `EMAIL_FROM`: send account email over SMTP (Gmail works without a domain; docs/operations/email.md). Or use the webhook below.
- `JOBPILOT_TRUST_PROXY=1`: behind a same-host reverse proxy, rate-limit by the forwarded client address.
- `EMAIL_DELIVERY_URL` and `EMAIL_DELIVERY_TOKEN` — webhook accepting `{ to, template, token?, expiresAt?, link? }` (templates: `jobpilot-email-verification`, `jobpilot-password-reset`, `jobpilot-account-exists`) and returning a successful HTTP status. For verification emails, `link` is `${APP_ORIGIN}/verify-email#token=…`; put it in the email as is. The token is in the fragment so it never reaches server logs.
- Accounts: `/signup` creates one, `/verify-email` handles the emailed link and resends, `/login` signs in. Outside production the sign-up page shows a "verify now" link instead of sending email.
- `CV_STORAGE_DIR` — absolute private path outside the web root.
- Installed `better-sqlite3` and `clamscan` executable.
- `NODE_ENV=production`; this disables `x-dev-user-id` and enables Secure cookies.

The local SQLite adapter is single-node oriented. For replicated/serverless deployment, use PostgreSQL and private object storage before launch. See [`docs/phase1-security-review.md`](./docs/phase1-security-review.md).

## Job sources (331, all through official public APIs or documented feeds)

Jobs are collected from 322 company careers boards (Greenhouse, Ashby, Lever) plus Himalayas, Jobicy and
Arbeitnow, under each provider's published terms. Run `pnpm collect`, then browse **/jobs**.
See docs/features/job-sources.md.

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
pnpm test:network
pnpm test:collector
pnpm typecheck
pnpm check
```

`pnpm test:all` runs Node and Python collector tests. Run `pnpm typecheck` and `pnpm check` as separate gates; CI runs all three gates on Node 24 and 26.

When pnpm cannot be installed due to sandbox network limits:

```bash
node --experimental-strip-types --test
node scripts/check-project.mjs
PYTHONPATH=services/collector python3 -m unittest discover -s tests/collector -v
tsc --noEmit --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck --allowImportingTsExtensions --typeRoots /opt/nvm/versions/node/v22.16.0/lib/node_modules/ts-node/node_modules/@types
```

CI verifies the native `better-sqlite3` install and test matrix. Email webhook contract behavior and ClamAV fail-closed behavior are covered with local mocks; neither a real email provider nor a real ClamAV scanner has been validated. The local SQLite backup/restore check can be run with `pnpm backup:check -- ./.data/jobpilot.sqlite /secure/path/backup.sqlite`; it does not prove production durability. See [`docs/operations/production-runbook.md`](./docs/operations/production-runbook.md) and [`docs/operations/postgres-migration-plan.md`](./docs/operations/postgres-migration-plan.md).

## Project plan

- [`docs/PROJECT_STATUS.md`](./docs/PROJECT_STATUS.md) — authoritative consolidated status, blockers, release posture and recommended work order.
- [`PHASES.md`](./PHASES.md) — phase goals and exit criteria.
- [`SECURITY.md`](./SECURITY.md) — reporting guidance and current deployment constraints.
- [GitHub Actions CI](./.github/workflows/ci.yml) — automated gates; uses the committed lockfile and frozen dependency installation.
- [`memory.md`](./memory.md) — append-only verified work, tests, blockers, and handoff history.
- [`docs/`](./docs/) — PRD, architecture, schema, database, automation safety, and collection-engine plan.

Do not implement application automation outside documented and authorized workflows. Do not use stealth or fingerprint manipulation to defeat access controls, bypass CAPTCHAs, or reverse-engineer private ATS endpoints.

## Prefill rehearsal and AI drafting (in progress)

- `pnpm prefill:rehearse --url <greenhouse-or-lever-url> --facts <facts.json> --i-consent` fills a public application form in a local Chrome with your confirmed facts, reads every value back and prints a field-by-field report with a screenshot. It never submits, and stops on sign-in walls and verification checks.
- Tailored CV and cover-letter drafts can use Gemini when `JOBPILOT_LLM_PROVIDER`, key, model and `JOBPILOT_LLM_DATA_USE_REVIEWED=true` are set; otherwise the existing templates are used.
- See [`docs/features/prefill-rehearsal.md`](./docs/features/prefill-rehearsal.md) for rules, privacy, trade-offs and what is not done yet.
- Autopilot (remembered answers, sensitive-question defaults, autonomous submit with confirmation checks) is built but **off**; see [`docs/features/autopilot.md`](./docs/features/autopilot.md). CAPTCHA solving is deliberately not built.

## Application confirmation mode (CLI)

Final application confirmation is **required by default**. From the repository root:

```bash
pnpm jobpilot settings get require-application-confirmation
pnpm jobpilot settings set require-application-confirmation true
pnpm jobpilot settings set auto-submit true
pnpm jobpilot settings set auto-submit false
```

`auto-submit=true` is an explicit preference, not a blanket permission. It cannot override adapter authorization, source policy, platform-required confirmation, missing/uncertain candidate facts, or a human-verification challenge. At present, the registered `manual-web` adapter does not support submission, so opting in does not enable automatic submissions. Local CLI preferences live in `.jobpilot/settings.json` (git-ignored); `JOBPILOT_REQUIRE_APPLICATION_CONFIRMATION` takes precedence. The future UI should persist this preference per authenticated user using the shared settings contract.

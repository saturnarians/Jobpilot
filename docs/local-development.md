# Local development and Docker

This stack is for local development and testing, not production. It uses the existing Node API, SQLite, private Docker volumes, synthetic jobs, and an email webhook mock. It does not contact real job boards, send email, call an LLM, or submit applications.

## Start

Requirements: Docker Engine and the Docker Compose plugin.

    docker compose up --build -d
    docker compose --profile demo run --rm seed-demo
    docker compose ps
    curl http://127.0.0.1:3000/health
    curl http://127.0.0.1:3000/ready
    curl 'http://127.0.0.1:3000/api/v1/jobs?limit=10'

The API is published only on loopback at port 3000. The database and CV files use named volumes. Demo listings are clearly labeled synthetic; example.com application links are placeholders and must not receive real personal data.

Register a local account with POST /api/v1/auth/register. In development, the API returns a verification token, so no real inbox is needed. The email mock validates the webhook contract and returns 202 without sending or storing email. Use the returned token with POST /api/v1/auth/verify-email, then log in.

Example registration:

    curl -i http://127.0.0.1:3000/api/v1/auth/register \
      -H 'content-type: application/json' \
      -d '{"email":"demo@example.test","password":"local-demo-password-123"}'

Use the exact response fields in docs/api_contract.md.

## Mock and test boundaries

- Jobs: synthetic fixtures only; source is disabled and no external collection runs.
- Email: validates bearer token and payload shape; never delivers or logs message bodies/tokens.
- LLM: not required; current drafting baseline is deterministic and provenance-aware.
- CV scanning: production still requires real ClamAV and must fail closed if unavailable. Never use a mock scanner in production.
- Application submission: not implemented. The prepare endpoint requires consent and returns the employer URL; it never submits.
- Browser collectors: HTTPX remains opt-in. Scrapling, Crawl4AI, and CloakBrowser are not installed or enabled here.

## Useful commands

    docker compose logs -f api
    docker compose logs email-mock
    docker compose down
    docker compose down -v   # deletes local database and CV volumes
    pnpm install
    pnpm test:all
    pnpm test:journey      # the whole job hunt on a fake employer (docs/operations/testing.md)
    pnpm check

The seed is idempotent. Re-run it to refresh demo rows without deleting account data. Use docker compose down -v only when you intentionally want to reset all local state.

## Before real deployment

Do not reuse development credentials, mock webhook, local admin token, or development identity mode. Production still requires a supported persistent database topology, private object storage, a real email provider, ClamAV, reviewed source permissions, secret management, backup/restore evidence, and deployment/security testing.

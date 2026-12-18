# Security, accessibility and load checks

Automated checks that run in CI on every pull request, on `main`, and weekly (new advisories appear for code that hasn't changed). All the tools are open source or free for public repositories.

| Check | Tool | Workflow | Fails the build when |
|---|---|---|---|
| Known-vulnerable dependencies | `pnpm audit`, `pip-audit` | `security` | a high or critical advisory affects a package shipped in the image, or any collector package |
| Leaked credentials, whole git history | gitleaks | `security` | a credential pattern appears in any commit (`.gitleaks.toml` lists the only exceptions: fake test values) |
| Code patterns (injection, SSRF, path traversal…) | GitHub CodeQL, `security-extended` | `codeql` | findings appear under **Security → Code scanning** |
| Dependency updates | Dependabot | weekly PRs | — (npm, pip, Docker images, compose files, Actions) |
| One account reaching another's data | `tests/tenant-isolation.integration.test.ts` | `CI` | any id-bearing route answers 2xx to another account, or the owner's export changes |
| Security headers, cookies, leaks | OWASP ZAP baseline | `live-checks` | a rule marked FAIL in `.zap/rules.tsv` matches |
| Accessibility | axe-core (WCAG 2.2 A/AA) | `live-checks` | any serious or critical violation on a checked page |
| Speed under load | k6 | `live-checks` | over 1% errors, or the 95th percentile is over 500 ms (API) or 300 ms (pages) |

Third-party GitHub Actions are pinned to a commit (`uses: owner/action@<sha> # vX.Y.Z`), so a moved tag can't change what runs in CI; Dependabot updates the pin. (CodeQL flagged the unpinned ones when these checks were added.)

`live-checks` runs the **real production image** started the way production starts it (production mode, read-only filesystem, no capabilities), with 5,000 seeded jobs and a verified account. Reports are attached to each run as the `live-check-reports` artifact.

## Cross-account isolation

Every route that takes an id is listed in `tests/tenant-isolation.integration.test.ts`. Ada creates one of everything (CV, profile, facts, materials, applications, saved job and search, search chat and memory, warm-intro contacts and draft, saved answers), then Ben calls each route with Ada's ids and realistic bodies. Ben must never get a 2xx or see Ada's data, and Ada's full data export must be identical afterwards. That catches a write that answered "not found" but still happened.

**When you add a route that takes an id, add it to `ROUTES` in that test.**

The sweep found one problem when it was added: the warm-intro view answered someone else's application with an empty `200` instead of `404`. No data leaked, but it confirmed the application existed. It now answers `404` like every other application route.

## SSRF (the server fetching addresses users give it)

Reviewed when these checks were added. JobPilot fetches user-supplied addresses in two places: reading a job page (Instant Apply), and reading a page for warm-intro contacts. Both go through `packages/extraction/src/public-job-fetch.ts`, which:
- accepts only `https://`
- resolves the host once and connects to that exact address (no DNS-rebinding window)
- refuses every private and special-purpose IPv4 range: loopback, RFC 1918, link-local including cloud metadata `169.254.169.254`, carrier-grade NAT, test and benchmark networks, multicast and reserved
- re-checks every redirect (at most a few)
- has timeouts and a size limit

It resolves IPv4 only, so a host with only IPv6 addresses is refused rather than fetched unchecked. Form filling checks the same rules before opening a page, after redirects, and before screenshots.

## ZAP baseline

The baseline scan crawls the app for a minute and inspects every response passively (it doesn't attack anything), so it's safe even against a live site. Rules marked **FAIL** in `.zap/rules.tsv`:
- cookies missing HttpOnly, Secure or SameSite
- missing clickjacking protection, `X-Content-Type-Options` or a Content Security Policy
- server version or `X-Powered-By` leaks
- permissive cross-origin settings
- error or debug disclosure
- personal data in responses

Rules marked **IGNORE**, each with its reason in the file:
- *Absence of anti-CSRF tokens:* JobPilot uses an Origin check on every state-changing request plus `SameSite=Strict` cookies instead.
- *HSTS:* CI scans over plain http; in production, Caddy serves HTTPS and sets it.
- *Timestamps in JSON.*

Everything else is reported as a warning.

The scan is unauthenticated: it covers the public pages and how the API answers signed-out requests. Signed-in behaviour is covered by the integration tests and the isolation sweep.

## Accessibility

`scripts/ci/a11y-check.ts` checks `/login`, `/signup`, `/reset-password`, `/verify-email`, `/privacy` and `/terms`, then signs in and checks `/dashboard`, `/queue`, `/applications`, `/form-fills`, `/automation`, `/automation/agents`, `/jobs`, recommendations, `/jobs/chat`, `/resume` and its tabs, the `/account` pages and `/launch`. When it was added it found, and we fixed:
- the search-chat log containing list items without a list (serious)
- the resume skills box having no label (critical)

Automated checks catch roughly a third of accessibility problems. Before a public launch, also do a keyboard-only pass (every action reachable with Tab, visible focus) and a screen-reader pass (Orca on Fedora, NVDA on Windows, VoiceOver on macOS).

## Load test

`scripts/load/k6-browse.js` signs in once, then each virtual user loops through the most common traffic, pausing 0.5–2.5 s like a person reading:
- job searches, including pay and exclude filters (50%)
- recommendations, the queue and saved jobs (25%)
- pages (15%)
- `/health` (10%)

Writes are left out on purpose: they're rate-limited per user and call outside services (AI, email), so they wouldn't measure the server.

The CI numbers come from a shared GitHub runner, so treat them as a regression alarm, not capacity. To measure your server, run k6 from **another machine**, off-peak, with a verified test account:

```bash
docker run --rm -v "$PWD/scripts/load:/s:ro" -e BASE_URL=https://jobs.example.com \
  -e EMAIL=loadtest@example.com -e PASSWORD='…' -e VUS=50 -e DURATION=3m grafana/k6:1.7.0 run /s/k6-browse.js
```

Raise `VUS` until a threshold fails; the last passing value is roughly how many people browsing at once one server handles. Watch Grafana while it runs ([monitoring.md](monitoring.md)). The 10,000 requests per minute in the project goals is about 170 per second.

## Run them yourself on Fedora

```bash
pnpm audit --prod && pip-audit -r services/collector/requirements.txt      # pip install --user pip-audit
docker run --rm -v "$PWD:/repo:ro" zricethezav/gitleaks:v8.30.1 git /repo --config /repo/.gitleaks.toml --redact
node --experimental-strip-types --test tests/tenant-isolation.integration.test.ts
# Accessibility against a local dev server (pnpm dev), with a verified account:
JOBPILOT_CHECK_BASE_URL=http://localhost:3000 JOBPILOT_CHECK_EMAIL=you@example.com JOBPILOT_CHECK_PASSWORD='…' \
  CHROME_BIN=/usr/bin/google-chrome node --experimental-strip-types scripts/ci/a11y-check.ts
```

`pnpm admin users verify <email> --reason "…"` marks a test account verified when no email can be sent (it's recorded in the audit log).

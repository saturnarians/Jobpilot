# JobPilot Job Collection Engine

Status: **Phase 2 started — feed-first HTTPX collector and authenticated job APIs implemented; source activation remains opt-in.**

## Goal

Collect public job data from sources JobPilot is permitted to access, normalize it into a consistent job record, deduplicate records, track freshness, and expose source-level health and quota metrics.

## Technology decision

Use a small Python collection worker alongside the existing TypeScript API. Crawl4AI, Scrapling, and HTTPX are Python-first tools; keeping them in a worker avoids awkward cross-language bindings inside the Node API. Communicate through a narrow internal API or durable queue when Phase 5 adds infrastructure.

| Component | Responsibility | Default use |
|---|---|---|
| Official APIs, RSS/Atom, documented feeds | Preferred ingestion | First choice whenever available and permitted |
| HTTPX | Async HTTP transport, timeouts, conditional requests, bounded retries | Simple pages and documented endpoints |
| Scrapling | HTML parsing and extraction from allowed pages | Static or semi-structured HTML where selectors/parsers are needed |
| Crawl4AI | Browser-backed rendering and clean content extraction | Only for authorized, JavaScript-heavy sources where ordinary HTTP is insufficient |
| CloakBrowser | Optional browser provider, disabled by default | Verify its current API, licensing, and compatibility before implementation. Use only for explicitly permitted browser workflows; do not enable fingerprint spoofing or anti-bot evasion. If a source blocks automated collection, stop and use an approved API/feed or seek permission instead. |

CloakBrowser is an architecture slot only, not an implemented integration. Do not claim it works until a compatibility spike and contract tests pass. Crawl4AI and Scrapling overlap in some browser/extraction capabilities. Do not run both against every URL. Select one path per source adapter based on measured reliability and cost.

## Pipeline

1. **Source registry** — source ID, owner, permission basis, allowed paths, attribution, terms URL/review date, rate/concurrency limits, cache/retention policy, parser version, and enabled/disabled state.
2. **Scheduler** — prioritizes due sources; enforces per-source and per-domain concurrency, request budgets, and cancellation.
3. **Fetch strategy** — API/feed → HTTPX → Scrapling parser → Crawl4AI rendering only when needed and allowed.
4. **Extraction** — title, company, location, work mode, description, posted date, deadline, apply URL, source URL, source ID, and extracted timestamp. Unknown values stay null; do not infer facts silently.
5. **Validation and normalization** — URL scheme/host checks, length limits, date parsing, canonicalization, and source-specific validation.
6. **Deduplication** — prefer source ID; otherwise use a canonical source URL and a conservative normalized fingerprint. Preserve source provenance and avoid merging uncertain matches automatically.
7. **Persistence** — job record plus source observation, fetch status, parser version, first/last seen timestamps, and content hash. Database implementation follows the Phase 1 persistence decision.
8. **Observability** — fetch success rate, parse success rate, latency, stale-source count, quota use, 429/403/challenge counts, duplicate rate, and records rejected by validation. Redact secrets and avoid storing unnecessary personal data.

## Safety and access policy

- Only collect sources with a documented permission basis and an adapter-specific policy review.
- Respect applicable site terms, robots guidance, rate limits, `Retry-After`, and source-specific restrictions; robots.txt is guidance, not a substitute for permission.
- Do not bypass CAPTCHA, access controls, login restrictions, or anti-bot challenges. Do not use browser fingerprint spoofing or stealth settings to defeat blocking.
- On 401/403, challenge pages, or explicit blocking, stop or disable the adapter and surface a source-health event; do not rotate identities to continue.
- Use bounded retries with exponential backoff and jitter only for transient errors. Honor `Retry-After`; never retry indefinitely.
- Cache where allowed; use `ETag` / `If-Modified-Since` when supported. Apply documented retention and deletion rules.
- Keep collection separate from applying to jobs. A listing being collected never authorizes an application submission.

## Suggested source adapter contract

Each adapter should expose:

- `sourceId`
- `policy` (permission basis, allowed hosts/paths, request budget, concurrency, cache and retention rules)
- `discover()` to return candidate job URLs or records
- `fetch()` to retrieve an allowed source representation
- `parse()` to produce normalized candidate records
- `health()` to report recent success, failure, latency, and quota data

The adapter runner—not individual adapters—owns timeouts, quotas, cancellation, retry policy, metrics, and audit events.

## Test plan before enabling a source

- Unit tests for normalization, URL validation, date parsing, deduplication, and unknown/missing fields.
- Contract tests against saved fixtures; no live site is required for the normal test suite.
- Source-policy tests for disabled adapters, host allowlists, request limits, and challenge/403 stop behavior.
- Integration tests with a local fixture server for timeouts, 429 + `Retry-After`, malformed HTML, duplicate listings, conditional requests, and cancellation.
- Load tests for bounded concurrency and queue backpressure; establish real limits from measurements rather than guessing.
- A source cannot be enabled until its permission basis, attribution, retention, quota, and parser tests are recorded.

## Implemented Phase 2 slice

- Python worker at `services/collector/jobpilot_collector/` using HTTPX for a JSON feed adapter.
- Source policy requires an explicit permission basis, attribution, terms URL and review timestamp, exact hostname allowlist, HTTPS (HTTP only for explicit loopback tests), bounded timeouts and response size, a source-specific request interval, and a recorded retention window. The retention setting is recorded for policy governance; automated expiry/deletion is still a follow-up.
- Source requests do not follow redirects. HTTP 401/403 disables the source; HTTP 429 records `Retry-After` cooldown; 304 responses avoid reparsing unchanged feeds.
- JSON records are validated and normalized; unsafe URL schemes, invalid dates, missing required fields, and oversized feeds are rejected. Unknown work mode remains `UNKNOWN` rather than being guessed.
- SQLite schema adds `job_sources`, `jobs`, `job_source_runs`, and tenant-scoped `saved_jobs`. Job IDs are stable per source + external ID; content hashes identify changed records; first-seen and last-seen timestamps support freshness tracking.
- Authenticated API routes: `GET /api/v1/jobs` (search, location/work-mode filters, bounded pagination), `GET /api/v1/jobs/:id`, `POST /api/v1/jobs/:id/save`, `GET /api/v1/jobs/saved`, `PATCH /api/v1/jobs/:id/save`, and `DELETE /api/v1/jobs/:id/save`.
- Source activation is opt-in. The first tests use a local fixture server and do not scrape or access a third-party job board.
- Crawl4AI, Scrapling, and CloakBrowser remain optional future adapters; they are not installed or claimed to be integrated. Add them only for an explicitly permitted source where tests demonstrate a need.

## Run the collector

Install Python dependencies from `services/collector/requirements.txt`, then configure the feed explicitly:

```bash
export JOBPILOT_FEED_URL='https://feed.example/jobs.json'
export JOBPILOT_FEED_SOURCE_ID='my-permitted-feed'
export JOBPILOT_FEED_NAME='My permitted feed'
export JOBPILOT_FEED_ALLOWED_HOSTS='feed.example'
export JOBPILOT_FEED_PERMISSION_BASIS='Documented permission / API terms URL'
export JOBPILOT_FEED_TERMS_URL='https://feed.example/terms'
export JOBPILOT_FEED_TERMS_REVIEWED_AT='2026-10-13T00:00:00Z'
export JOBPILOT_FEED_ATTRIBUTION='Required source credit'
export JOBPILOT_SOURCE_ENABLED='true'
export JOBPILOT_DB_PATH='./.data/jobpilot.sqlite'
PYTHONPATH=services/collector python3 -m jobpilot_collector.cli
```

Do not enable a source until its actual terms, permission, attribution, retention, and request budget have been reviewed. The example hostname is a placeholder and will not work as a real feed.

## Implementation order

The initial Phase 2 slice is implemented and fixture-tested. Next: review and enable one real permitted feed, verify its schema and attribution requirements, then add source-specific parsing. Only add Scrapling/Crawl4AI when static JSON/API ingestion cannot satisfy an authorized source; CloakBrowser remains disabled pending separate compatibility and policy review.

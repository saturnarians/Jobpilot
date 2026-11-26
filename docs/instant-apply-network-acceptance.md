# Instant Apply — Network Acceptance Strategy

**Decision:** The hermetic local HTTPS integration harness is the mandatory, blocking CI acceptance test for the IA-1 public-page network adapter. Real public job-page probes are a separate, non-blocking staging suite.

## 1. Blocking CI suite: hermetic local HTTPS

Run:

```bash
pnpm test:network
```

The suite starts a local HTTPS server on an ephemeral loopback port and creates a short-lived self-signed test certificate with OpenSSL. It does not require public internet, external DNS, live job boards, or third-party services.

The test resolves the synthetic public hostname to a documentation-range public IPv4 address for policy validation, then routes only the test socket to `127.0.0.1`. The production request path still uses Node's HTTPS client, TLS certificate verification, the real response reader, and the real redirect/timeout/size handling. The loopback override is available only when `NODE_ENV=test` and is never used by production API calls.

The suite must cover:

- Trusted local certificate succeeds; untrusted certificate fails.
- HTTPS request sends to the expected hostname and verifies TLS.
- Same-host redirects are followed and revalidated.
- Redirect loops and redirects to private/non-HTTPS targets are rejected.
- Non-HTML content is rejected.
- Declared and streamed response-size limits are enforced.
- Request timeout is enforced.
- Extracted JSON-LD JobPosting fields are normalized from the real HTTPS response.

The test is explicitly invoked as a separate CI step on both supported Node lines (24 and 26), before the full Node/Python suite. It remains part of the general Node test discovery as well.

**Acceptance rule:** IA-1 cannot pass its network-adapter acceptance gate unless `pnpm test:network` passes on Node 24 and Node 26 in GitHub Actions.

## 2. Non-blocking staging suite: real public job pages

The staging probe workflow is separate from blocking CI:

- Workflow: `.github/workflows/staging-job-probes.yml`
- Script: `scripts/staging-job-probes.mjs`
- Schedule: weekdays at 07:17 UTC, plus manual `workflow_dispatch`.
- Default configuration: committed `scripts/staging-job-probes.json` (one to five public HTTPS URL entries with `label`, `url` and optional `enabled`). The repository Actions variable `JOBPILOT_STAGING_PROBE_URLS` can override it.

Example configuration shape:

```json
[
  { "label": "greenhouse-example", "url": "https://boards.greenhouse.io/example/jobs/123" },
  { "label": "lever-example", "url": "https://jobs.lever.co/example/123" }
]
```

The checked-in configuration contains the reviewed initial candidates. Disabled entries are reported as skipped and are never fetched. Do not add or enable a source until its terms and intended use have been reviewed.

The script processes probes sequentially and reports only metadata, not full HTML or job descriptions. It checks:

- Fetch and extraction success.
- JSON-LD `JobPosting` presence versus metadata fallback.
- Presence of job title and hiring organization.
- Possible anti-bot/challenge responses.
- Fetch/extraction failures that may indicate markup, TLS, availability or policy drift.

Probe warnings never fail the main CI workflow or block a merge. The staging workflow itself is marked `continue-on-error`; its output is an operational signal for investigation, not a release gate. No stealth, fingerprint manipulation, CAPTCHA bypass, proxy rotation or retry storm is permitted.

If the staging workflow has no repository variable override, it loads the committed JSON configuration. The mandatory CI smoke path explicitly passes an empty variable and therefore remains network-free.

## 3. What staging can and cannot prove

Staging can reveal that a previously supported public page changed schema, switched to metadata-only markup, became unavailable, or began returning an anti-bot/challenge response. It cannot prove that all job sources are authorized, that all sites are supported, or that a source permits redistribution or automated collection.

Do not turn a staging probe into a production source adapter without a separate source-terms and permission review. Keep the list small (one to five pages), review it periodically, and replace expired listings with new reviewed examples.

## 4. IA-1 evidence record

Record exact CI run IDs and commit SHAs for the blocking local HTTPS suite in `memory.md`. Record staging results separately as non-blocking observations. A green staging workflow must never substitute for a failed hermetic test; a failed staging probe must never be reported as a failed blocking CI gate.


## 5. Initial staging probe source review (2026-11-26)

The initial candidate set is stored in `scripts/staging-job-probes.json`. The staging workflow uses this committed configuration by default; a repository Actions variable named `JOBPILOT_STAGING_PROBE_URLS` can override it.

| Probe | State | Review |
|---|---|---|
| OpenAI / Ashby | Disabled | The Ashby job-page path is not disallowed by the retrieved `jobs.ashbyhq.com/robots.txt`, but OpenAI's Terms of Use prohibit automatic or programmatic extraction from OpenAI services. Keep this candidate disabled unless the applicable terms change or written permission is obtained. |
| PolicyMe / Lever | Enabled | Lever's official Postings API documentation says published postings are publicly viewable and may be scraped by third parties. This supports a narrow public-posting compatibility probe; it is not a general content-reuse licence. |
| Entefy / Lever | Enabled with limits | The public job page was accessible during review. Entefy's Terms of Use assert ownership/licensing of site material and restrict reproduction; the reviewed terms did not expressly prohibit automated access. The probe only checks extraction metadata and does not retain or republish descriptions. |

Operational limits remain unchanged: at most five URLs, sequential requests, weekday schedule, no retries/stealth/CAPTCHA bypass, no raw HTML or job-description persistence, and a non-blocking workflow. A source that returns an access denial, challenge, or rate limit is recorded as a warning and is not worked around.

This is a technical source-risk review, not legal advice or a conclusion that all downstream storage, display, redistribution or commercial use is licensed. Re-review source terms before changing the probe's purpose or retention behavior.


## 6. First live staging observation (2026-11-26)

GitHub Actions staging run `45861327851` completed on commit `2f7dce6aaacc7a0b546166375e0116b061b0cab8`.

- `openai-ashby-disabled-terms-review`: `skipped` as configured; no request was made.
- `policyme-lever`: `ok`, extraction method `JSON_LD`, title present, hiring organization present, no warnings.
- `entefy-lever`: `ok`, extraction method `JSON_LD`, title present, hiring organization present, no warnings.

This is a point-in-time compatibility observation for these two pages only. It does not authorize redistribution or establish ongoing availability. The workflow is non-blocking and runs on reviewed feature-branch updates, weekdays, and manual dispatch.


### Ashby replacement review

No replacement Ashby-hosted page was enabled. Ashby's official public Job Postings API documentation describes retrieving an organization's published postings so that the organization can populate its own careers page; it does not expressly grant third-party aggregators permission to extract or reuse those postings. Until clearer permission is established, keep the OpenAI/Ashby candidate disabled and do not substitute another Ashby customer page based only on public visibility.

# Job sources

JobPilot collects open jobs only from APIs whose owners publish them for this purpose. Nothing is scraped,
there are no logins, and every job keeps a link and credit to where it was published.

**334 sources** (`services/collector/sources/registry.json`); the 325 older ones verified live on 2026-12-06, the SmartRecruiters and Personio boards added 2026-12-12 (Breezy, BambooHR, Recruitee 2026-12-13) and still to be checked with `pnpm collect:verify`:

| Kind | Sources | API | Terms that apply |
|---|---|---|---|
| Company careers boards on Greenhouse | 163 | `boards-api.greenhouse.io/v1/boards/{board}/jobs` | Public GET endpoints, no key. Only the application endpoint needs auth, and JobPilot never uses it. |
| Company careers boards on Ashby | 126 | `api.ashbyhq.com/posting-api/job-board/{board}` | Ashby's documented public posting API. |
| Company careers boards on Lever | 33 | `api.lever.co/v0/postings/{board}` (and the EU host) | Public postings API, made for showing a company's jobs on other sites. |
| Company careers boards on Personio | 3 | `{company}.jobs.personio.de/xml` | Personio's documented XML feed, no credentials. DTDs and entities are refused before parsing. |
| Breezy HR, BambooHR, Recruitee boards | 3 (bold, agbl, bunq; feeds answered 2026-12-13) | `{company}.breezy.hr/json`, `{company}.bamboohr.com/careers/list`, `{company}.recruitee.com/api/offers/` | Undocumented JSON behind careers pages (Recruitee's help says a token is needed). **Enabled by the operator on 2026-12-13**, who accepted the legal basis. Set the provider's `"enabled": false` to stop. |
| Company careers boards on SmartRecruiters | 3 | `api.smartrecruiters.com/v1/companies/{company}/postings` | SmartRecruiters' documented public Posting API. Newest 100 postings per board; the list has no description. Identifiers are case-sensitive. |
| Himalayas (remote jobs) | 1 | `himalayas.app/jobs/api` | Attribution; apply through the API's `applicationLink`; no resubmission to aggregators; data refreshes daily. |
| Jobicy (remote jobs) | 1 | `jobicy.com/api/v2/remote-jobs` | Credit Jobicy with a link to each listing; never present listings as your own; a few requests a day. |
| Arbeitnow (Europe, remote) | 1 | `www.arbeitnow.com/api/job-board-api` | Free; don't abuse it; link back. |

Excluded on purpose:

- **Remotive**: its terms forbid showing its jobs to collect sign-ups, which JobPilot does.
- **We Work Remotely**: needs a partner token.
- **LinkedIn, Indeed, Glassdoor**: their terms forbid automated collection.
- **Workday career sites** (`*.myworkdayjobs.com`): Workday's official Recruiting APIs belong to each employer's own
  tenant (OAuth, integration accounts), and public career sites only expose an undocumented internal endpoint
  (`/wday/cxs/…`) with no third-party terms. Reviewed 2026-12-06; not collected. Workday jobs still reach you through
  the aggregators above, or by opening one and capturing it with the extension ([Workday](workday.md)).

Each provider's terms are recorded in the registry (`permission_basis`, `terms_url`, `terms_reviewed_at`), and
the collector refuses to enable a source without them. Terms change, so **re-read them before relying on a
source commercially**, and update `terms_reviewed_at` when you do.

## Pasted links that need a browser

A link you paste is read directly. Some pages stay empty until their scripts run; with `JOBPILOT_FIRECRAWL_API_KEY` set,
[Firecrawl](https://www.firecrawl.dev/pricing) renders those (1 credit a page, 1,000 free a month) and the same reader
takes the job from the result. It is used only for a pasted link that came back without readable text, never to collect
jobs, and never for a page that refused JobPilot. Without a key, or if it fails, you are pointed to the extension.

## How a source is fetched

- **Cooldown per source:** company boards every 6 hours, Jobicy and Arbeitnow every 6 hours, Himalayas daily
  (its data refreshes daily). A pass runs every 15 minutes and only fetches sources whose cooldown has passed.
- **Polite:** requests to the same host are at least 1 second apart, with ETag/If-Modified-Since support.
  Redirects are refused, and every page URL must be on the source's allowlisted host. Response size and
  record count are capped.
- **Pagination** (Himalayas, Arbeitnow) stays within the source's request budget: the newest 500 Himalayas jobs a day.
- **Errors:** an HTTP 401 or 403 disables the source permanently until an operator re-enables it. HTTP 429
  respects `Retry-After`. One failing source never stops the others.
- **Freshness:** jobs that disappear from a source are expired after its retention period (14–30 days).
- **Links:**
  - Himalayas jobs keep Himalayas' own application link, as its terms require.
  - Jobicy and Arbeitnow jobs link to their listing pages.
  - Company-board jobs link to the employer's posting. If the employer's link isn't https, they fall back to the board's own https page.

## Running it

**Locally on Fedora:**

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -r services/collector/requirements.txt
pnpm collect                                 # one pass; jobs land in ./.data/jobpilot.sqlite, which pnpm dev reads
pnpm collect --only greenhouse-stripe        # one source
pnpm collect:verify --report report.json     # live check of every source; writes nothing
```

Then open **http://localhost:3000/jobs**.

**Production** (`deploy/compose.production.yml`): the `collector` service runs
`collect_all --loop 900` against the shared database volume, with the same hardening as the other containers.

## Browsing: `/jobs`

Three tabs: **Matched** (`?view=recommended`, jobs scored against the resume), **All jobs**, and **Saved searches**
(`?view=searches`: pause, delete, automate). The chosen job is shown beside the list from 1024px; on smaller screens it
takes the list's place, and Back returns to the same spot.

All jobs can be searched by role, skill or company, [location](location-matching.md) and work arrangement. These are kept in the address bar.
Every job links to the original posting with the source's credit line. Actions:

- **Check fit** (All jobs) scores the job against your profile and lists terms your profile lacks.
- **Save** keeps the job on your saved list.
- **Not for me** (Matched) hides the job for good.
- **Prepare application** shows the consent statement first. It reads the job page into an Instant Apply session
  for review; nothing is submitted.

## Keeping the list healthy

The `job-sources` workflow (`.github/workflows/job-sources.yml`) fetches each source's first page, parses it with
JobPilot's parsers, validates every record, and classifies each source:

- **OK**: has jobs.
- **EMPTY**: a real board with no openings right now. Normal, not a failure.
- **NOT_FOUND**, **HTTP_ERROR**, **ERROR**: failing.

**On pull requests** that touch the collector, it posts the full report as a PR comment.

**Every Monday**, it compares the result with the previous week's report, which is downloaded from that run:

- A source failing in **both** weeks opens one GitHub issue, labelled `job-sources`, titled "Job sources need
  attention (N)". Each entry says what to do: remove it, rediscover it, or disable it. GitHub notifies
  everyone watching the repository.
- A source failing for the first time is listed as "watching" and only alerts if it fails again next week.
  A board down for an afternoon never pages anyone.
- Later runs update the same issue, and close it with a comment once the confirmed sources pass again.
- If the check itself breaks, the run fails, and GitHub emails the workflow's owner.

Meanwhile users are protected at runtime: the collector skips past failing sources, switches off any that return
401/403, and expires their jobs after the retention period.

**Testing the alert:** Actions → job-sources → Run workflow → tick *alert test*. This adds a deliberately
non-existent board. Run it twice to open the issue, then once without the box ticked to close it.

**Adding companies:** most arrive by themselves from pasted links (next section). By hand:

1. Put candidate board names (the part after `boards.greenhouse.io/`, `jobs.lever.co/` or `jobs.ashbyhq.com/`) in
   `services/collector/sources/discover-candidates.txt`, one per line.
2. The workflow's discovery step finds which system each one is on and reports it on the PR.
3. Add the hits to the registry and remove the candidates file.

You can also run `python -m jobpilot_collector.collect_all --discover FILE` yourself.

## Sources suggested by pasted links

When a user pastes a job link (the `/launch` page, the extension, Telegram or an AI assistant), JobPilot looks at
which company board it belongs to. If it is a board the collector can read, the whole board can become a source,
so **everyone** gets that company's jobs, not only the person who pasted one.

```mermaid
flowchart LR
  P[User pastes a job link] --> R{Which board?}
  R -->|Greenhouse, Lever, Ashby,<br/>SmartRecruiters, Personio| C[Collector checks the<br/>public feed]
  R -->|Breezy, BambooHR, Recruitee| Q[Operator review]
  R -->|Any other site| Q
  R -->|LinkedIn, Indeed, Glassdoor,<br/>Workday, social links| X[Never suggested]
  Q -->|approve a board| C
  C -->|has jobs| A[Added: collected for everyone]
  C -->|no jobs| E[Checked again weekly]
  C -->|404| N[Not found]
```

**How it works**

1. The API reads the board from the link (`packages/contracts/src/job-board-link.ts`) and records it in
   `job_source_suggestions` (migration 039). This never slows down or fails the user's own request.
2. Each collector pass checks up to 10 suggested boards, most-pasted first
   (`services/collector/jobpilot_collector/suggestions.py`). The check is the same single request a normal fetch makes,
   parsed and validated the same way.
3. A board with jobs is **added**. It is built exactly like a registry entry: the provider's terms, attribution, host
   allowlist, cooldown and size limits all apply. From then on, every full pass collects it.

**What is never fetched without an operator**

- **Providers without documented terms** (Breezy, BambooHR, Recruitee; `"auto_add_suggestions": false` in the registry).
  The operator accepted these for the boards in the registry, not for any board a user pastes.
- **Any other site.** Only its host is recorded. To collect it, JobPilot first needs a reader for it
  (`providers.py` and a registry provider with its terms); approving the host alone does nothing.
- **Never suggested at all:** LinkedIn, Indeed and Glassdoor (their terms forbid collection), Workday (no third-party
  terms, see above), and social or short links (Telegram, WhatsApp, X, bit.ly).

**Privacy.** A suggestion stores the board or host only, never who pasted it or the full link.

**Limits.** At most 5,000 suggestions are kept (after that, only existing ones are counted again). A board the
provider says does not exist is checked again only if someone pastes it more than 30 days later. A check that keeps
failing stops after 5 attempts.

**Operator commands** (on the server):

```bash
pnpm admin sources suggestions                         # what was suggested, review items first
pnpm admin sources suggestions --status NEEDS_REVIEW
pnpm admin sources approve recruitee::acme --reason "read their careers terms"   # checked on the next pass
pnpm admin sources reject ashby::someco --reason "recruitment agency reposts"    # stops collection, hides its jobs now
```

Both decisions are written to the audit log. A rejection is final: pasting the board again does not undo it.

**Trade-offs**

- The catalogue grows where users are actually looking, including companies the hand-picked registry misses.
- Added boards have names derived from the board slug ("acme-labs" → "Acme Labs"); the attribution link always
  opens the real posting.
- More sources mean longer passes. Each board still respects its 6-hour cooldown, and requests to one host stay
  1 second apart.
- An added board is not in `registry.json`, so the weekly `job-sources` health check does not cover it yet. The
  collector still switches it off on HTTP 401/403 and expires its jobs like any other source. To keep one
  permanently, add it to the registry; the registry entry then takes over.

## Trade-offs

- **Company boards rather than big job sites.** Many more sources to maintain, but the data comes straight from
  employers, under terms that permit this use, and links straight to the real application.
- **Duplicates across sources** are hidden (see below). The match is on employer and title, not location, so a
  rare false match is possible, for example two different "Engineer" roles at one company listed by two
  aggregators.
- **Registry display names.** A few were derived from the board name. The attribution link always opens the
  real posting, so the name never misdirects anyone.

## Duplicates

When a job appears in more than one source (an aggregator and the employer's own board, say), `/jobs` shows one copy:

- **Same opening** = same employer and same job title after normalising. "Acme, Inc." matches "acme", and
  "Engineer (Go)" matches "engineer – go". Location is left out because aggregators word it differently.
- **Which copy wins:** the employer's own board (Greenhouse, Lever, Ashby) beats an aggregator. Between two
  aggregators, the lower source id wins, so the result is stable.
- **Several openings with the same title in one source** are all kept (Lagos and Berlin are two real jobs).
- **Filters are respected:** a copy is hidden only if the preferred copy also matches your search. If only the
  Himalayas copy says "Nigeria", it still shows when you filter by Nigeria.

The collector stores `dedupe_key` and `dedupe_rank` on each job (migration 019).

## Company logos and sizes

Job cards show the company's logo, and the open job its size, when a source allows it
(`companies.py`, table `company_details`). Without a logo the card shows the company's first letter.

| What | From | Rules |
|---|---|---|
| Logo, Himalayas jobs | `companyLogo` in the feed | Downloaded from Himalayas' image host. |
| Logo, company boards | Wikidata (P154), file from Wikimedia Commons | Only files marked public domain or CC0, so no credit is owed. The logo stays the company's trademark; JobPilot only uses it to show whose job it is. |
| Number of employees, company boards | Wikidata (P1128, CC0) | Only counts dated within the last 3 years, shown with their year. |

- **Company boards need `"wikidata": "Q…"` in the registry** (119 have it). Check the item by hand: it must be the
  company, with its website. Matching by name picked a film for Calm and a person for HubSpot. Leave it out when unsure.
- **Served by JobPilot** (`/api/v1/company-logos/{hash}`), so a job page never tells another site who is looking.
  PNG, JPEG and WebP up to 200 KB, recognised by their bytes; never SVG, which can carry scripts.
- **Polite:** 60 logos per pass, one a second. Facts are asked again after 30 days, a failed logo after 7.
  Details of companies without open jobs are deleted.
- **Not collected:**
  - *Company ratings.* Glassdoor, Indeed and LinkedIn forbid collecting theirs, and no open source has them. They need
    a licensed data provider.
  - *Jobicy logos.* Its feed names them, but its site refuses to let programs download them.
  - *Arbeitnow, Greenhouse, Lever, Ashby* send no logo.

## Pay

Each job card shows the pay range when the posting has one, with where the figure came from.

| Source | Where the pay comes from |
|---|---|
| Ashby | Structured compensation (`includeCompensation=true`): the *Salary* component's min, max, currency and interval. Equity and bonus are not shown as pay. |
| Lever | Structured `salaryRange` (min, max, currency, interval), when the employer filled it in. |
| Himalayas | `minSalary`, `maxSalary`, `currency`, `salaryPeriod`. |
| Jobicy | `salaryMin`/`salaryMax` (older responses: `annualSalaryMin`/`annualSalaryMax`), `salaryCurrency`, `salaryPeriod`. |
| Greenhouse and everything else | Read from the description (marked *read from the description*). Greenhouse publishes structured ranges only through a per-job request, which would mean one extra request per job across 163 boards. |

The description reader (`services/collector/jobpilot_collector/pay.py`) is strict on purpose:

- A number counts only with a **currency** right next to it **and salary wording** nearby ("salary", "compensation", "pay range", "base", "per year", "/hr").
- A single amount also needs a period ("per year", "hourly").
- Funding, revenue, budgets and 401(k) are ignored.
- Ranges that are implausibly wide or large are dropped.
- When a posting lists several pay zones in one currency, the overall low–high is shown.

Fortnightly amounts are shown per year. Amounts stay in the posting's own currency: nothing is converted.

Columns: `jobs.pay_min`, `pay_max`, `pay_currency`, `pay_period` (`YEAR`/`MONTH`/`WEEK`/`DAY`/`HOUR`) and `pay_source` (`STRUCTURED`/`TEXT`). Both the API and the collector add them if missing, so either can be upgraded first (migration 024).

# Dashboard pages

Short pages, one question each. They share the navigation in `layout.ts`.

| Page | Answers | Data |
|---|---|---|
| `/welcome` | How do I start? See [onboarding.md](onboarding.md) | resume import, saved searches, recommendations |
| `/dashboard` (Overview) | What needs me now? | `GET /api/v1/dashboard` |
| `/queue` | Which matches should I act on? | `GET /api/v1/queue`, `POST /api/v1/queue/bulk` |
| `/applications` | Where is each application? | `GET /api/v1/applications`, `POST /api/v1/applications/:id/applied` |
| `/form-fills` | Did the forms fill correctly? | `GET /api/v1/dashboard`, `GET /api/v1/accuracy` |
| `/automation` | What does JobPilot fill in, for which jobs, and may it submit? | `GET`, `PUT /api/v1/resume`, `/api/v1/application-answers`, `/api/v1/saved-searches`, `GET /api/v1/autopilot`, `PATCH /api/v1/execution-preference` |
| `/automation/agents` | What runs in the background? | `/api/v1/agents` |
| `/resume`, `/resume/experience`, `/resume/skills` | What does JobPilot know about me? | `GET` and `PUT /api/v1/resume` |
| `/resume/cv` | Which CV is attached, and can it fill my resume? | `/api/v1/profile/cv`, `/api/v1/resume/import/*` |
| `/admin…` (admins) | Health, queues, users, results, job sources, agents, accounts, audit log | `/api/v1/admin/*` |

Each resume page shows part of the resume and saves the whole of it, with the version it loaded, so the other parts stay
as they were and two open tabs cannot overwrite each other. Leaving with unsaved edits asks first.

On `/automation` each box saves when it changes: personal details, address and links go to the resume, and the work
authorization answers to the saved answers (they need `JOBPILOT_DATA_ENCRYPTION_KEY`, and are filled in only where
`JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS` is on; the page says so when they are not). The minimum fit score is kept per
saved search; the slider sets all of them. Who submits has its own Save button, because that choice should be deliberate.

`GET /api/v1/dashboard` (web session only; extension tokens are refused) returns:

- **nextActions**, high priority first:
  - prefill runs needing the person: `SUBMISSION_UNKNOWN` (check by hand; never retried), `NEEDS_USER_INPUT`,
    `BLOCKED` (sign-in page or verification check) and `READY_FOR_REVIEW`
  - ready and new queue items, and why there are no matches
  - missing resume sections
  - no saved answers
  - 80% of the monthly form-fill limit reached
- **account**: email, name (from the resume), role, plan, usage and limits.
- **resume**: version and which of basics, work, education and skills are filled.
- **savedAnswers**: count.
- **applications**: total, count by status, and how many were started in the last 7 days and in the 7 days before.
- **queue**: count by status and number of saved searches.
- **prefill**: the latest run per Instant Apply session, newest 100 (site host, result, whether it needs the person).

It composes existing services in `apps/api/src/application/dashboard.ts` and owns no tables.

## What counts as submitted

An application becomes `SUBMITTED` when the person presses **I applied** (or an operator marks it with `pnpm admin`).
A form JobPilot submitted itself is recorded on the form fill, not on the application, so it shows under Form fills.
That is why the Overview has no "submitted" number: neither source is complete alone.

## How the pages are built

- `list.ts` has the shared markup (header, skeleton, failure message, searchable list), `app.client.ts` the shared
  browser code. Each page adds its columns and actions in its own `*.client.ts`.
- Search and filter run in the browser and are kept in the address (`/queue?status=READY&q=acme`). Lists show 20 rows
  a page, 8 on a phone, where each row becomes a card. `/api/v1/queue` returns at most 200 rows; the page says so
  when there are more.
- Text is set as DOM text, never as HTML from data, under the same nonce-based CSP as the other pages.
- Navigation is one sidebar: fixed from 1024px, a native popover below that, plus a bottom bar on phones. Less used pages are
  under *More tools*. **Go to…** (Ctrl K, or Cmd K on a Mac) finds a page by name.
- Sidebar order: **Your workspace** (Overview, Find jobs, Opportunities, Queue, Applications, Form fills, Resume), **More
  tools** (folded), **Admin** (admins only), then **Settings** (Account, Automation, Log out) at the bottom, where people
  look for them on a phone. The phone's bottom bar stays Overview, Queue, Find jobs, Applications and More.
- The Overview's **Closing soon** card lists up to 3 deadlines ([opportunities.md](opportunities.md)).

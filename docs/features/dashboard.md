# Dashboard (`/dashboard`)

Status: implemented (PR C). One page that answers "what needs me, and how am I doing?"

`GET /api/v1/dashboard` (web session only; extension tokens are refused) returns:

- **nextActions**, high priority first:
  - prefill runs needing the person: `SUBMISSION_UNKNOWN` (check by hand; never retried), `NEEDS_USER_INPUT`,
    `BLOCKED` (sign-in page or verification check) and `READY_FOR_REVIEW`
  - missing resume sections
  - no saved answers
  - 80% of the monthly form-fill limit reached
- **account**: email, role, plan, usage and limits.
- **resume**: version and which of basics, work, education and skills are filled.
- **savedAnswers**: count.
- **applications**: total, count by status, and the 10 most recent.
- **prefill**: the latest run per Instant Apply session (site host, result, link back to the session).

The page has the signed-in sidebar (`layout.ts`, also on `/account`), the queue and recent applications in the main
column, and two cards at the side: **Autopilot** (the person's execution mode, from `GET /api/v1/autopilot`, with a link
to change it) and **Your progress** (submitted applications out of all of them, and counts by group).

The page renders with `textContent` only (no HTML from data), under the same nonce-based CSP as the other pages.
It composes existing services in `apps/api/src/application/dashboard.ts` and owns no tables.

Trade-off: one aggregate read rather than one call per widget. It means fewer round trips on a phone, and every
query is bounded (20 runs, 10 recent applications). If the page grows, split it rather than letting it grow
unbounded.

# Match coach

An agent in the worker that notices customers whose searches found nothing for a week and **suggests** one change. It never changes a search itself: the customer presses **Apply** or **No thanks** on their dashboard.

## Why

The admin page's *Zero matches* figure shows how many people get nothing; those people quietly leave. With many users nobody can look at each account, so the worker does, every hour (`packages/scoring/src/match-coach.ts`).

## How it decides

It starts from the same reason the dashboard shows (`ScoringService.whyNoMatches`), then works out one concrete change from the customer's own data:

| Why there are no matches | Suggestion | How the number is worked out |
|---|---|---|
| Jobs are found, but none reach the minimum | **Lower the minimum** by the smallest step that would have matched something, **never below 5/10** (a partial fit) | Jobs already scored for them at or above the new minimum that aren't in their queue yet |
| The search finds fewer than 5 jobs | **Drop the city** or **drop the remote/hybrid/on-site filter**, whichever finds more (at least 5) | The search run again without that filter |
| The CV is empty | Nothing from the coach: the dashboard asks for the CV | — |

Example on the dashboard: *Lower the minimum on "Backend" to 6/10: that would have matched 4 jobs this week.*

Rules, not a language model: each suggestion is one explainable change with a real number behind it, and costs nothing to compute.

## Limits

- At most **one open suggestion** per customer, and at most **one new suggestion a week**.
- An unanswered suggestion **expires after 14 days**.
- **Apply** changes only the field shown, and marks the search to be re-scored on the worker's next pass. The customer can change it back on the jobs page.
- Suspended accounts are skipped.

## Watching it

- `/admin` → *Matches per user*: suggestions offered, applied, declined, waiting, expired (last 7 days). Same in `pnpm admin matches` and `GET /api/v1/admin/matches` (`coach` field).
- Worker log line `match_coach_sweep` with counts, when it offers or expires anything.
- Before changing the rules, run `pnpm sim:users`: it offers suggestions to the simulated users and reports zero-match users and precision **if every user pressed Apply** (seed 42: 25% → 13%, precision unchanged).

## API

| Method | Path | |
|---|---|---|
| GET | `/api/v1/match-suggestions` | The customer's open suggestion, or `null` |
| POST | `/api/v1/match-suggestions/{id}/accept` | Apply it (changes the search) |
| POST | `/api/v1/match-suggestions/{id}/dismiss` | No thanks (changes nothing) |

Only the owner can see or act on a suggestion; other accounts get 404 (`tests/tenant-isolation.integration.test.ts`).

## Data

Table `match_suggestions` (migration 029): the search it applies to, the change as JSON (`{"minScore":6}`), the expected number, status and timestamps. Deleted with the account; included in the data export.

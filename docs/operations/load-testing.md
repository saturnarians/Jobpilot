# Load testing: many users at once

`pnpm load:users` shows how the API holds up when many signed-in users browse at the same time. It uses a **simulator database only**; it refuses anything else.

## Run it (Fedora)

```bash
pnpm install
pnpm sim:users --users 5000 --jobs 10000 --keep    # ~20 min on one core; prints "Database kept: /tmp/jobpilot-sim-…/sim.sqlite"
pnpm load:users --db /tmp/jobpilot-sim-XXXX/sim.sqlite --users 1000 --seconds 60
```

Start small (`--users 100`), then raise it until the verdict says *Overloaded*. That number is your current ceiling.

## What it does

1. **Signs users in** by writing one session per simulated user, hashed the way `AuthService` stores them, so no 5,000 password logins. They are deleted at the end.
2. **Starts the API** on that database as one Node process, the way it is deployed. On Linux it pins the API to CPU core 0 and itself to the other cores (`taskset`), so they don't compete.
3. **Browses:** each user sends the same request mix as `scripts/load/k6-browse.js` (40% search, 10% filtered search, 10% recommendations, 15% pages, …), then "reads" for 0.5–2.5 s, and repeats. Users join over a ramp of up to 30 s, which is left out of the results.
4. **Reports** per endpoint: requests, rate, p50/p95/p99 time, and how many failed. *No answer* means a timeout or refused connection.

| Option | Default | Use |
|---|---|---|
| `--users` | 500 | Simultaneous users (≤ the simulated users in the database) |
| `--seconds` | 60 | Length of the test |
| `--think-min` / `--think-max` | 0.5 / 2.5 | Seconds between a user's requests. Real users are slower: try 5 / 15 |
| `--base` | — | Test a server you started yourself on the same `--db` |
| `--out` | — | Also write the JSON summary |
| `--max-error-rate` | — | Exit 1 above this share of failures (for CI) |

## Safety

- Every user in `--db` must be `sim-N@sim.example`, or it stops before writing anything.
- It refuses to run with `NODE_ENV=production`.
- It only removes the sessions it created.

## Results (2 vCPU, API on one core, SQLite, 10,000 jobs)

Same machine, same 5,000 simulated users, same request mix. *Fast clicking* is 0.5–2.5 s between requests (the default); *realistic* is `--think-min 5 --think-max 15`.

| Users | Pace | Before (2026-12-10) | After indexed search (2026-12-11) |
|---|---|---|---|
| 500 | fast | 14% failed, p50 0.7 s | **0% failed, p50 2 ms**, p95 22 ms |
| 1,000 | fast | 66% failed, p50 10 s | **0% failed, p50 4 ms**, p95 83 ms |
| 2,000 | fast | — | 0.3% failed, p50 78 ms, p95 1.2 s (the limit) |
| 5,000 | fast | 85% failed | 15% failed (over the limit) |
| 5,000 | realistic | **99.9% failed** | **0% failed, p50 3 ms, p95 54 ms** |

**One API process now answers about 1,000 requests a second, up from about 65.** 5,000 people browsing at a normal pace send about 500 a second, so they fit with room to spare.

## Search

Job search used to be the whole problem. Each request scanned every job twice, once to count and once to list a page, with `LIKE '%…%'` on title, company and full description, and checked every job for duplicates. better-sqlite3 runs queries on Node's only thread, so for those ~25 ms every other request waited, even `/health`.

What changed (migration `030_job_search_index.sql`, `ApiPersistence.listJobs`, `routes/jobs.ts`):

1. **Trigram index (SQLite FTS5).** It indexes every 3-letter piece of the text, so it answers the same "contains this anywhere" question as before. It only narrows the candidates: the original `LIKE` still checks each one, so results are identical. 300 random searches on the 10,000-job simulator gave the same rows, order and totals as the old scan. Queries under 3 characters ("qa", "ui") still scan.
2. **Listing order as an index**, so a page of 20 reads about 20 rows instead of sorting every match (3 ms → 0.05 ms).
3. **Count capped at 1,000 on the jobs page.** It shows "1,000+". The match coach and scoring still get exact counts.
4. **30-second shared cache** of each search's job list (not of fit scores, which are per user). Simultaneous identical searches run once. New jobs appear within 30 s.
5. **`+d.active` in the duplicate check**, here and in recommendations. Without table statistics, SQLite would otherwise use the new listing index there and compare every job with every job. A test checks the plan.

Triggers keep the index current for every writer, including the Python collector. They re-index only when text actually changes, since the collector rewrites it on every sighting. Index rows use their own `INTEGER PRIMARY KEY`, so `VACUUM` and `VACUUM INTO` (backups) can't break them. On an existing database the first start builds the index: about 0.8 s for 10,000 jobs. Its size is roughly the size of the job text.

**Trade-offs:** the index uses extra disk space, and every new job is written twice. The jobs page says "1,000+" instead of an exact total, and listings can be up to 30 s old.

## Limits

- The generator and the API share one machine. A second machine gives cleaner numbers.
- The worker (page reading, form filling, AI) does not run during the test. See [scaling](scaling.md) for those limits.
- Simulated job descriptions are short (~180 characters), so real searches are slower than measured here.

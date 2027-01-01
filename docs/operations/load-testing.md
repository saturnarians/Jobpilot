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

## Sign-in surge

`pnpm load:signin` logs in many simulated users at once with their real passwords, so every request runs the real
password check, and meanwhile times `/health` every 100 ms to see whether the rest of the site waits.

```bash
pnpm load:signin --db /tmp/jobpilot-sim-XXXX/sim.sqlite --users 2000 --ramp 5
pnpm load:signin --db … --users 500 --same-ip      # everyone behind one address, like MTN/Airtel/Glo CGNAT
```

Each user gets their own address (from 100.64.0.0/10) unless `--same-ip`. It removes the sessions and sign-in
rate-limit counters it made. The report gives signed in per second, login time, `/health` time and event-loop lag.

## Pipeline throughput

`pnpm load:pipeline` runs the real worker against a copy of the simulator database (the original is never written),
with a stand-in AI server (`scripts/load/stand-in-model.ts`) that answers every call after `--latency` ms like a
hosted model. It reports users scored and AI calls per minute, identical repeated calls, the peak number of calls in
flight, and how long 5,000 users would take at that rate.

```bash
pnpm load:pipeline --db /tmp/jobpilot-sim-XXXX/sim.sqlite --users 60 --latency 1500
pnpm load:pipeline --db … --users 60 --latency 1500 --max-parallel 8   # a provider that refuses above 8 calls at once
```

Browser form filling is not in it: a fill is 30–90 s of real Chrome per form (`tests/full-journey.browser.integration.test.ts`),
and its capacity is lanes × RAM, see [scaling.md](scaling.md).

## Baseline before the 2027-01 performance work (2 vCPU workspace, API on one core, 5,000-user simulator)

| Test | Result |
|---|---|
| 300 logins over 2 s | all signed in, 32/s; `/health` waited up to **2.3 s** |
| 2,000 logins over 5 s | **406 got no answer**; login p50 18 s, p95 45 s; `/health` waited up to **17 s** |
| 5,000 logins over 10 s | **2,600 got no answer**; slowest login 114 s; `/health` waited up to **17.5 s** |
| 500 logins from one address | **490 refused** (10 logins per 15 min per address) |
| Pipeline, 60 users, model answers in 1.5 s | 11 users/min, 148 AI calls/min, **at most 4 calls in flight** (one per scoring lane, each user's calls one after another); 5,000 users ≈ **7.6 h** |
| `pnpm worker --once` | its scoring lanes asked for the same user at the same time and all but one gave up: **1 call in flight** |

Why: the password check (`scryptSync`, about 45 ms) ran on the API's only thread, so logins were checked one at a
time and every other request waited behind them; and sign-in limits were per address only.

## After: password checks off the main thread (same workspace and simulator)

| Test | Before | After |
|---|---|---|
| `/health` slowest during 2,000 logins | 17 s | **37 ms** |
| Event loop held (max) during 2,000 logins | 632 ms | **23–41 ms** |
| 2,000 logins, API on 2 cores (`--no-pin`) | 406 no answer, site frozen | **all 2,000 signed in** in 46 s (44/s) |
| 5,000 logins, 2 cores | 2,600 no answer | 3,172 signed in within the pages' minute of retrying (42/s); needs ~4 cores for all |
| 500 logins from one address | 490 refused | **498 signed in** |

One core checks about 24 passwords a second; capacity grows with cores. Details: [accounts.md](../features/accounts.md#password-checks-under-load).

## After: durable scoring claims, fair turns and the process split (same workspace, stand-in model at 1.5 s)

| Pipeline test | AI calls/min | In flight | 5,000 users |
|---|---|---|---|
| Before (one worker, 4 lanes) | 148 | 4 | 7.6 h |
| `--once` before / after | — / 153 | 1 / 4 | — |
| Two `worker-ai` processes (`--processes 2`) | 294 | 8 | 3.8 h |
| One process, 16 lanes (`--lanes 16`) | 476 | 16 | 2.3 h |

Every run made the same 794 calls for the same 60 users: no user scored twice. With a real provider, its
concurrency limit sets the ceiling (`--max-parallel`). Details: [orchestration.md](orchestration.md).

## On PostgreSQL

Both load tests take `--database-url` in place of `--db` (`scripts/load/load-database.ts`). Make the PostgreSQL
simulator database once from the SQLite one:

```bash
pnpm db:up                                                   # Fedora: podman (docs/operations/postgres.md)
pnpm sim:users --users 5000 --jobs 10000 --keep
psql postgres://jobpilot:jobpilot_local_only@127.0.0.1:5432/postgres -c 'CREATE DATABASE jobpilot_sim'
DATABASE_URL=postgres://jobpilot:jobpilot_local_only@127.0.0.1:5432/jobpilot_sim pnpm db:copy-to-postgres --from /tmp/jobpilot-sim-XXXX/sim.sqlite
pnpm load:signin   --database-url postgres://…/jobpilot_sim --users 2000
pnpm load:pipeline --database-url postgres://…/jobpilot_sim --users 60 --lanes 16
```

The sign-in test removes the sessions and rate-limit rows it made. The pipeline test works on a copy
(`CREATE DATABASE … TEMPLATE`, a few seconds for 1.2 million rows) and drops it at the end.

### SQLite vs PostgreSQL (2027-01-01, same 2 vCPU workspace, 5,000-user simulator, PostgreSQL 18 + pgvector on the same machine)

| Test | SQLite | PostgreSQL |
|---|---|---|
| 2,000 logins, API on 2 cores (`--no-pin`) | all signed in, 45.5 s (44/s) | all signed in, 47.2 s (42/s) |
| 2,000 logins, API on 1 core (two runs each) | 1,792 / 1,653 signed in (23–25/s) | 1,692 / 1,695 signed in (24/s) |
| Pipeline, 60 users, 16 lanes | 475 AI calls/min, 100 s | 506 AI calls/min, 94 s |
| Pipeline, 60 users, 2 `worker-ai` processes | 293/min | 290/min |
| Pipeline, 300 users, 2 processes × 16 lanes (32 in flight) | 1,053/min, 220 s, 5,000 users ≈ 1 h | 1,122/min, 212 s, 5,000 users ≈ 1 h |

What it shows:

- **The database is not the bottleneck at this size.** Sign-ins are limited by the password check, at about 24 per core
  per second. The pipeline is limited by AI latency and lanes. Both databases give the same numbers within noise, and
  PostgreSQL is 3–7% faster when many workers write at once.
- **PostgreSQL costs no speed on one machine**, even though its server shared the 2 cores with the API, the workers
  and the load generator.
- **What PostgreSQL adds is room to grow:** workers on other machines, more processes without one write lock, and
  vector and trigram indexes. That doesn't show on one 2-core machine.
- The 1-core sign-in runs also fall short on SQLite. A single core checks about 24 passwords a second, so 2,000 logins
  need more than the pages' minute of retries. Give the API more cores (accounts.md#password-checks-under-load).

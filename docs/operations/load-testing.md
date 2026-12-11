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

## Baseline (2026-12-10, 2 vCPU, SQLite, 10,000 jobs)

| Users | Answered/s | Failed | p50 |
|---|---|---|---|
| 500 | 70 | 14% | 0.7 s |
| 1,000 | 77 | 66% | 10 s |
| 5,000 | 66 | 85% | 10 s |

**The ceiling is about 65–75 requests a second.** Job search scans the whole jobs table twice per request (`LIKE '%…%'` on title, company and description, plus a count). The SQLite driver blocks Node's only thread while it runs, so every other request waits. An FTS5 index measured 16 ms → 1.7 ms for the same query. Re-run this test after each fix and compare.

## Limits

- The generator and the API share one machine. A second machine gives cleaner numbers.
- The worker (page reading, form filling, AI) does not run during the test. See [scaling](scaling.md) for those limits.
- Simulated job descriptions are short (~180 characters), so real searches are slower than measured here.

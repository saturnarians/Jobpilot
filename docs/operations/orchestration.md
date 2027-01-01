# Orchestration: who goes next, fairly and durably

Background work waits in durable queues in the database: page reading (`instant_apply_outbox`), Chrome form filling
(`prefill_rehearsals`) and scoring (`saved_searches` due for a pass). Every claim is a lease, so work taken by a
process that dies comes back when the lease ends, and nothing is lost on restart. This page is about **who goes
next** when many people are waiting.

## Whose turn it is

Every queue picks the next job in the same order (`packages/persistence/src/fair-turns.ts`):

1. **Tenants under their fair share first.** `JOBPILOT_TENANT_FAIR_SHARE` (default 2) running jobs per tenant in
   each queue. It is a soft cap: a tenant at its share is still served when nobody else is waiting, so a lone user
   gets every lane. (A tenant is one person today; a team or school sharing one workspace shares it.)
2. **What a person asked for before what the pipeline queued on its own.** A pasted link, a "Fill" click, a
   Telegram or MCP request (priority 0) goes before Autopilot's own work (`queue:` keys, priority 1).
3. **The tenant with the fewest jobs running, then the one served longest ago.**
4. **The user with the fewest jobs running, then the one served longest ago.**
5. **The oldest waiting job.**

"Served" is recorded in `queue_turns` when a job is claimed, as a number counting up per queue, so the order never
reads finished work and two turns in the same millisecond still have an order.

## Scoring claims

Scoring used to remember in each process which users it was scoring. With more than one `worker-ai` process, two
could score the same user at once and pay for the same AI calls twice; and in `pnpm worker --once` the lanes asked
for the same user at the same moment and all but one gave up. Now a user being scored is a row in `scoring_claims`
with a 30-minute lease: every lane in every process skips claimed users, a finished pass releases at once, a failed
one holds the user back 5 minutes (no hot retry loop), and a crashed process's users come back when the lease ends.

## Measured (2 vCPU workspace, 5,000-user simulator, stand-in model answering in 1.5 s)

| | Before | After |
|---|---|---|
| Picking the next form, 20,000 waiting (5,000 users) | 27 ms for the pick query, growing with all past forms | **8 ms** for the pick (12 ms for the whole claim with its updates), growing only with what is waiting |
| `pnpm worker --once`, 40 users | 1 call in flight; 15 of 40 scored in 5 min | **4 in flight; all 40 in 3.5 min** |
| Two `worker-ai` processes, 60 users | could score a user twice | **294 AI calls/min, 8 in flight, 0 users scored twice** (the same 794 calls as one process) |
| One process, `JOBPILOT_SCORING_CONCURRENCY=16` | | **476 calls/min; 5,000 users ≈ 2.3 h** (was 7.6 h at the default 4) |

Run them yourself: `pnpm load:pipeline --db … --users 60 --latency 1500 [--processes 2] [--lanes 16] [--once]`
([load-testing.md](load-testing.md#pipeline-throughput)).

## Trade-offs

- **Fair, not fastest for one person.** Someone with 50 forms waiting gets one turn in each round, not all their
  forms first; people who just arrived get their first results sooner.
- **Picking still reads every waiting job**: the pick takes 8 ms at 20,000 and about 40 ms at 80,000 waiting. Each browser lane
  claims about once a minute, so this is a fraction of a percent of the database's time; a backlog that large is
  days of work, which the queue alerts report long before. Past that, PostgreSQL (`SELECT … FOR UPDATE SKIP LOCKED`)
  is the next step ([scaling.md](scaling.md)).
- **A lease is a guess of the longest pass** (30 minutes for scoring). A pass longer than that could be started again
  by another process; passes are bounded by 15 AI calls each within the model's time limit, well inside it.
- **More lanes need a provider that allows them.** `JOBPILOT_SCORING_CONCURRENCY` above what your provider allows at
  once turns into refused calls (rules estimates for the rest of that pass); `--max-parallel` in the load test
  simulates that limit.

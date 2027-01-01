# Worker roles: API, AI and Chrome in separate processes

JobPilot's work runs in separate processes so a slow AI provider, a crashing Chrome or a burst of page reading never
slows sign-in and pages, and each part restarts and scales on its own.

| Process | Runs | Resources |
|---|---|---|
| **api** | Pages and the HTTP API. It only accepts and stores background work; it never runs Chrome or batch AI. AI it does call is what a person clicked for (a draft, search chat, AutoFix), waiting on the network, not the CPU | CPU for password checks ([accounts.md](../features/accounts.md#password-checks-under-load)) |
| **worker** (`pages,scheduler`) | Reading job pages; the pipeline (queue → prepare → request fills), housekeeping, the daily digest, the Telegram bot | Light: network and database |
| **worker-ai** (`ai`) | Scoring matches with the model (`JOBPILOT_SCORING_CONCURRENCY` users at once) and job embeddings | Mostly waiting on the AI provider; ~200 MB with the local embedding model |
| **worker-browser** (`browser`) | Chrome form filling and remote apply (`JOBPILOT_PREFILL_CONCURRENCY` lanes) | 300–500 MB of RAM per lane; `WORKER_BROWSER_MEMORY_LIMIT` (default 2 GB) |

`deploy/compose.production.yml` runs these four. Locally, `pnpm worker` still runs every role in one process
(`JOBPILOT_WORKER_ROLES=all`, the default). To run only some: `JOBPILOT_WORKER_ROLES=ai pnpm worker`, or a comma
list such as `pages,scheduler`. Every role must be run by some process; an unknown role stops the worker at start.

## Health

Each process reports its own heartbeat: `worker` for all roles, otherwise `worker:ai`, `worker:browser`,
`worker:pages+scheduler`. The status report (`pnpm admin status`, `/admin`) shows the worker as:

- **OK** when every role was reported by a live process within 3 minutes;
- **DOWN, "No live worker runs: browser"** when a role has no live process (it crashed, or no process was given it);
- **DEGRADED** when a loop in a live process is stuck.

`/metrics` keeps one `jobpilot_heartbeat_age_seconds{process="worker"}`: the age of the least recently reported
role. So `JobPilotWorkerSilent` still fires when any part of the background work stops, and a heartbeat left from
before a split stops mattering once other processes cover its roles.

## Scaling each part

- **More AI throughput:** raise `JOBPILOT_SCORING_CONCURRENCY` on `worker-ai` (it mostly waits on the provider), up
  to what your provider allows at once. See [load-testing.md](load-testing.md#pipeline-throughput).
- **More forms at once:** raise `JOBPILOT_PREFILL_CONCURRENCY` and `WORKER_BROWSER_MEMORY_LIMIT` together
  (~500 MB per lane). Leases already make several browser processes safe; on more than one machine they need
  PostgreSQL ([scaling.md](scaling.md), step 3).
- **Page reading:** `JOBPILOT_WORKER_CONCURRENCY` on `worker`.

## Trade-offs

- **Isolation costs memory:** four Node processes instead of two, about 100 MB more at rest. On a 2 GB server,
  running `pnpm worker` as one process (`JOBPILOT_WORKER_ROLES=all`) is still fine.
- **Same database:** all processes share the SQLite file on one host (WAL mode, one writer at a time). That is
  what limits spreading them over machines until PostgreSQL.
- **Drafts on click stay in the API:** they wait on the AI provider, not the CPU, so they don't hold the event loop;
  moving them to a queue would add a wait with no gain at this size.

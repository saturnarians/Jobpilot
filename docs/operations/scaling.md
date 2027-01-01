# Scaling: what to add, and when

**Short answer: not yet.** JobPilot runs on one server: the API, the worker roles, the collector, and PostgreSQL with pgvector (ADR-0005, [postgres.md](postgres.md)), with Caddy in front. Add infrastructure when a **measured** signal says so ([monitoring.md](monitoring.md)), not before. Each piece you add is something else to run, secure, back up and pay for.

## Why the current setup is enough for now

| You might think you need | What JobPilot already has |
|---|---|
| A load balancer | Caddy terminates HTTPS and proxies to the API. With one API instance there is nothing to balance. Caddy can balance across several instances later (`reverse_proxy api1:3000 api2:3000`) with no new product. |
| Redis for queues | Durable queues in the database: leases, retries, dead-lettering (`instant_apply_outbox`, `prefill_rehearsals`, `application_queue`). They survive restarts, which an in-memory queue would not. |
| Redis for rate limits / sessions | Both are in the database (`rate_limit_buckets`, `sessions`), which is right while there is one API process. |
| Kubernetes | Docker Compose on one host, with restarts and health checks. |

## The order to scale in

The usual bottleneck is **not** web traffic. It's Chromium (each form-filling browser uses 300–500 MB of RAM) and the AI budget.

| Step | Do it when (signal from monitoring) | What it costs you |
|---|---|---|
| **1. A bigger server** (more RAM/CPU) | `HostMemoryLow`, `HostCpuBusy`, or `JobPilotQueueBacklog` on `prefill` while memory is tight | Minutes of downtime; nothing new to learn or run |
| **2. More worker lanes** (`JOBPILOT_PREFILL_CONCURRENCY` on `worker-browser`, `JOBPILOT_SCORING_CONCURRENCY` on `worker-ai`, `JOBPILOT_WORKER_CONCURRENCY` on `worker`; [worker-roles.md](worker-roles.md)) | Queue backlog with spare RAM | Nothing; `pnpm doctor` checks the RAM |
| **3. Managed or bigger PostgreSQL** | Database latency over 500 ms in `pnpm admin status`, connections near `max_connections` (add PgBouncer), or wanting managed backups and point-in-time recovery | Already PostgreSQL ([postgres.md](postgres.md)): point `DATABASE_URL` at Neon, Supabase or RDS, or give the `postgres` service more RAM |
| **4. A second API instance + load balancing** | API CPU sustained above 70%, p95 latency over 1 s on light modules, or needing zero-downtime deploys | CV files must move to shared object storage first (they are on local disk). Caddy does the balancing. |
| **5. Workers on other machines** | One machine can't hold enough browsers | Point them at the same `DATABASE_URL`; leases and durable scoring claims already make several workers safe ([orchestration.md](orchestration.md)) |
| **6. Redis** | Only with evidence: rate-limit/session tables becoming hot in PostgreSQL, live updates via pub/sub, or queue polling measured as a bottleneck at thousands of jobs per minute | Another stateful service. PostgreSQL's `SELECT … FOR UPDATE SKIP LOCKED` carries queues a long way before BullMQ/Redis is worth it |

## Rough capacity of one server

Estimates to check against your own Grafana numbers, not promises:

- **2 vCPU / 4 GB:** API + worker with 1–2 browsers + collector + monitoring. Hundreds of active users; form filling is the limit (one browser fills a form in about 30–90 s).
- **4 vCPU / 8 GB:** 4–6 browsers. Low thousands of active users.

Past that, follow the table above.

To measure where the current setup breaks, run [`pnpm load:users`](load-testing.md) on a simulator database.

# Monitoring: know when something breaks, and whether users come back

Everything here is open source or free. It answers four questions:

| Question | Where you see it |
|---|---|
| **Is it up?** | Outside pings (healthchecks.io or Uptime Kuma) + Prometheus alert `JobPilotApiDown` |
| **Which module isn't working?** | `pnpm admin status`, `GET /api/v1/admin/status`, Grafana "Modules" panel |
| **Are the queues moving?** | Same report: waiting, running, stuck and failed per queue; alerts on backlog and stuck work |
| **What happened to this request?** | `x-request-id` → Grafana Explore: its log lines (Loki) and its trace (Tempo) |
| **Do users come back?** | `pnpm admin retention`, `GET /api/v1/admin/retention`, Grafana "Users and retention" |

Alerts arrive on **Telegram** and/or **email**, each with what to check first.

## The pieces

```
 outside the server                         on the server
 ─────────────────                          ──────────────────────────────────────────────────────────
 healthchecks.io ◄── ping every minute ──── worker  (only while all its loops make progress)
 (dead-man's     ◄── ping every pass ─────── collector
  switch)        ◄── ping after backup ───── backup script
     │                                       │ heartbeats + queues + users live in the SQLite database
     └─► alerts you when pings STOP          ▼
                                            API ── /metrics (token) ──► Prometheus ──► Alertmanager ──► Telegram / email
                                                                          │
                                                                          └──► Grafana (dashboards)
```

**Why both?** Prometheus runs on the same server. If the whole server dies, Prometheus dies with it and can't tell you. The outside pings catch that: when the pings stop, the outside service alerts you. (Learning note: this pattern is called a *dead-man's switch*. You alert on the *absence* of a signal, because a dead system can't send "I'm dead".)

## What each module check means

`pnpm admin status` (exit code 1 when anything is DOWN):

| Module | OK | DEGRADED | DOWN |
|---|---|---|---|
| database | answers | slower than 500 ms | can't be read |
| worker | heartbeat in the last 3 min | running, but a loop made no progress for 15 min | no heartbeat for 3 min |
| collector | a pass in the last 45 min | over 20% of sources failed their last attempt | no pass for 45 min |
| queue:intake / prefill / pipeline | moving | an item stuck (lease expired), oldest waiting > 15 min, or permanent failures in 24 h | |
| backup | last backup < 26 h | none recorded, or older than 26 h | |
| ai | configured | today's budget used up (falls back to word matching) | |
| email, search | configured | | (OFF when not configured; not an error) |

Thresholds: `JOBPILOT_ALERT_*` in `.env.example`.

**Liveness vs readiness vs status** (learning note):
- `/health`: is the process alive? Used to restart it.
- `/ready`: can it serve requests (database reachable)? Used by Docker before sending traffic.
- `/api/v1/admin/status`: is *everything* working? For people and alerts, never for restarts. A worker outage must not make Docker restart the API.

## Matches

How many jobs JobPilot queued for each user (they cleared the user's saved-search minimum score). Admin page section *Matches per user*, `GET /api/v1/admin/matches?days=7`, or:

```
$ pnpm admin matches --days 7
Last 7 days · 300 users: 253 searching, 47 with no active saved search (they cannot get matches)
Matches per searching user: median 0, average 31.5, 90% get 114 or fewer
Zero matches: 136 users (54%)
```

- **Median, not average.** A few users with broad searches get hundreds of matches and pull the average up; the median is what a typical user sees.
- **Zero matches** is the number to act on: those users quietly leave. **Not searching** means they never set up a search, so it is an onboarding problem, not a matching one.
- Admins and suspended accounts are left out. Jobs a user dismissed from the job list without ever being queued are not matches.
- Prometheus: `jobpilot_matches_per_user_7d{stat="median|p90"}`, `jobpilot_users_zero_matches_7d`, `jobpilot_users_not_searching`.

To see what these figures would look like before you have users, run the [user simulation](simulated-users.md).

## Retention

"Active" on a day = the user signed in or did something: started an application, filled a form, saved a job or search, used the search chat, wrote a warm intro. The API records one row per user per day (`user_activity_days`: day only, no time, page, IP or device). Work the pipeline did on its own does not count, and neither do admins.

```
$ pnpm admin retention --weeks 6
Users: 41 · active today 9, this week 22, last 30 days 33 · stickiness (day/month) 27% · signups 7 d 6, 30 d 19

Share of each signup week still active N weeks later ("-" = not reached yet)
cohort      users  wk1  wk2  wk3  wk4  wk5
2026-10-26  7      71%  57%  43%  43%  29%
...
Average: wk1 64% · wk2 51% · wk3 40% · wk4 38% · wk5 29%
```

Read it like this: of the people who signed up in the week of 26 October, 71% came back the following week. A week counts only once it's completely over. **Stickiness** (daily ÷ monthly active) says how habitual the product is. For a job search tool, people use it in bursts, so watch the week-1 and week-4 trend rather than chasing a number.

Only totals leave the database: no ids or emails in the report, API or metrics. The activity rows are deleted with the account and included in its data export.

## Set it up

### 1. Outside pings (5 minutes, free; do this first)

1. Sign up at [healthchecks.io](https://healthchecks.io) (free: 20 checks) and create three checks:
   - `jobpilot-worker`: period 1 minute, grace 5 minutes
   - `jobpilot-collector`: period 15 minutes, grace 45 minutes
   - `jobpilot-backup`: period 1 day, grace 2 hours
2. Connect Telegram or email under **Integrations**.
3. Put the ping URLs in `deploy/.env.production`: `JOBPILOT_HEARTBEAT_URL_WORKER=`, `..._COLLECTOR=`, `..._BACKUP=`, then restart the stack.

Prefer self-hosting? Uptime Kuma push monitors do the same. Run it **on a different machine** (your Fedora laptop, a $0 free-tier VM), or it dies with the server.

### 2. Metrics, dashboards and alerts on the server

```bash
# deploy/.env.production already has JOBPILOT_METRICS_TOKEN (deploy/init.sh); older installs:
echo "JOBPILOT_METRICS_TOKEN=$(openssl rand -hex 32)" >> deploy/.env.production
docker compose -f deploy/compose.production.yml --env-file deploy/.env.production up -d

cp deploy/monitoring/.env.example deploy/monitoring/.env
#   paste the same JOBPILOT_METRICS_TOKEN, set GRAFANA_ADMIN_PASSWORD and a Telegram bot (steps in the file)
sh deploy/monitoring/init.sh
docker compose -f deploy/monitoring/compose.yml --env-file deploy/monitoring/.env up -d
```

**Fedora with Docker:** install Docker CE as in [run-locally.md](run-locally.md#3-production-rehearsal-on-your-laptop) (`docker compose` is the plugin, not the old `docker-compose`). SELinux stays enforcing: the volumes carry `:Z`, which relabels them so the containers can read them. Without it, Prometheus fails with `permission denied` on its config. Check with `getenforce` (should say `Enforcing`; don't switch it off to "fix" a mount).

Open the UIs through an SSH tunnel. They listen on 127.0.0.1 only, never on the internet:

```bash
ssh -L 3300:127.0.0.1:3300 -L 9090:127.0.0.1:9090 -L 9093:127.0.0.1:9093 you@server
# Grafana http://localhost:3300 (dashboard "JobPilot overview"), Prometheus :9090, Alertmanager :9093
```

Check it works: Prometheus → Status → Targets shows `jobpilot-api` **UP**. Test an alert: `docker compose -f deploy/compose.production.yml stop worker`; within about 5 minutes Telegram says the worker is silent; `start worker` and you get ✅ resolved.

Resources: about 1 GB of RAM in total (Prometheus 512 MB cap, Grafana 256 MB, the rest small), plus about 1 GB more with logs and traces (Loki 384 MB, Tempo 384 MB, Alloy 192 MB caps). On a 2 GB server, skip Grafana and use Prometheus's own graph page, or use Grafana Cloud's free tier. The trade-off: your metrics leave your server. To start without logs and traces, name the services: `docker compose ... up -d prometheus alertmanager grafana node-exporter`.

### 3. Error reports (optional)

Set `SENTRY_DSN` to a Sentry project (free tier) or a self-hosted [GlitchTip](https://glitchtip.com) (open source, same SDK). Every unhandled API error (HTTP 500) and worker failure is reported with its module. **Private by default:** no request data, users, cookies or breadcrumbs, and error *messages* are replaced by the error type, because a message can contain a URL or an email. Set `JOBPILOT_ERROR_REPORTS_INCLUDE_MESSAGES=true` only for a GlitchTip you host.

**Request tracing (optional):** set `SENTRY_TRACES_SAMPLE_RATE` (e.g. `0.1` = 10% of API requests). The Sentry SDK runs on OpenTelemetry; each traced request is one span named by method and module (`GET jobs`), never its URL, with its duration, and a 500 in it links to the error report. Sentry → Performance shows them. Traces count against the free tier's span quota, so keep the rate low.

### 4. Logs and traces (free, on the server)

**Logs.** The API and the worker write one JSON line per event: `{"level":"info","at":"…","service":"api","requestId":"…","event":"request",…}`. Every API request gets one line with its module, status and duration (never its URL); health checks and scrapes are left out. `JOBPILOT_LOG_LEVEL` (`debug`, `info`, `warn`, `error`) sets how much the API writes. Without Loki, search them on the server:

```bash
docker compose -f deploy/compose.production.yml logs api | grep '"requestId":"<x-request-id from the user>"'
```

With the monitoring stack running, **Alloy** reads Docker's log files and sends them to **Loki** (kept 14 days). In Grafana → Explore → Loki:

```
{service="api"} | json | requestId="<x-request-id>"
{service="worker", level="error"}
```

Alloy reads the files under `/var/lib/docker/containers` read-only, as root with no capabilities, and never gets the Docker socket (that would let it control every container). On Fedora it runs with `label=disable` because SELinux blocks reading Docker's own directory, and `:Z` must never relabel it. The service label comes from the `labels` logging option in `compose.production.yml`, which applies when the containers are next recreated (`up -d`). Rootless Docker keeps its files under `~/.local/share/docker/containers`: change that mount.

**Traces.** Set `OTEL_EXPORTER_OTLP_ENDPOINT=http://tempo:4318` in `deploy/.env.production` and restart the API. Each API request becomes one span in **Tempo** (kept 3 days), named by method and module (`GET jobs`) with its status and request ID, the same privacy rules as error reports. The trace ID is the request ID without dashes, so a user's `x-request-id` finds both: in Grafana a request log line links to its trace, and a trace links back to its log lines. Exporting is best effort: if Tempo is down, spans are dropped and requests carry on. The worker (same env file) sends one span per task that did work: `extract`, `prefill`, `score`, `pipeline_advance`, `remote_apply`, with its duration and whether it failed, never the job, user or URL; idle polls are not sent. Use them to see which step is slow (a form fill waiting on a site, a scoring pass waiting on the AI model). This needs no Sentry account; the Sentry tracing above is separate and optional.

Disk: Loki stops accepting lines when its disk is over 90% full, so `HostDiskFilling` (under 20% free) warns you first. Back up nothing here: logs and traces are for debugging, and the database backup is what matters.

### 5. Backups count too

The `backup` service ([backups.md](backups.md)) records a heartbeat after every successful run and pings `JOBPILOT_HEARTBEAT_URL_BACKUP`; `JobPilotBackupMissing` fires after 26 hours without one.

## Alerts

Defined in `deploy/monitoring/prometheus/alerts.yml`, unit-tested in `alerts.test.yml` (`promtool test rules`, run by the `monitoring` workflow).

| Alert | Severity | Fires when |
|---|---|---|
| JobPilotApiDown | critical | Prometheus can't scrape the API for 2 min |
| JobPilotModuleDown | critical | any module DOWN for 3 min |
| JobPilotModuleDegraded | warning | any module (except backup) degraded for 15 min |
| JobPilotWorkerSilent | critical | no worker heartbeat for 3 min |
| JobPilotWorkerLoopStuck | warning | a worker loop stuck for 5 min |
| JobPilotCollectorSilent | warning | no collection pass for 45 min |
| JobPilotSourcesFailing | warning | more than 20% of sources failing for 1 h |
| JobPilotBackupMissing | warning | no backup in 26 h (or never) |
| JobPilotQueueBacklog | warning | oldest waiting item more than 15 min old, for 5 min |
| JobPilotQueueStuck | warning | items stuck for 10 min |
| JobPilotQueueFailures | warning | more than 5 permanent failures in 24 h |
| JobPilotHighErrorRate | critical | over 2% of a module's requests are 5xx for 10 min (with real traffic) |
| JobPilotSlowRequests | warning | 95th percentile over 1 s for 15 min (AI and browser modules excluded) |
| JobPilotAiBudgetNearlyUsed | warning | 90% of today's AI calls used |
| HostDiskFilling / HostMemoryLow / HostCpuBusy | warning | under 20% disk, under 10% memory, CPU over 85% for 30 min |

Critical alerts repeat every hour until fixed, warnings every 4 hours. While the API is down, its module alerts are held back (they'd say nothing new).

## Security

- `/metrics` exists only when `JOBPILOT_METRICS_TOKEN` is set (≥ 32 characters, constant-time compare). Caddy refuses it from the internet (`respond /metrics 404`); Prometheus scrapes `api:3000` on the private Docker network.
- The metrics token is not the admin token: it can read totals, nothing else (least privilege).
- Metrics labels are fixed names (modules, queues), never paths with ids, users or URLs.
- Secrets for the stack live in `deploy/monitoring/secrets/` (git-ignored, written by `init.sh`).

## API

| Method | Path | Notes |
|---|---|---|
| GET | `/metrics` | Prometheus text format. `Authorization: Bearer <JOBPILOT_METRICS_TOKEN>` |
| GET | `/api/v1/admin/status` | Admin. 503 when anything is DOWN |
| GET | `/api/v1/admin/retention?weeks=8` | Admin. Totals only |

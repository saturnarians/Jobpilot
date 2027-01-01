# Using JobPilot: developer, admin, customer and agent

One page for the four ways JobPilot is used. Each section starts with the shortest path and links to the detail.

| Who | In one line | Section |
|---|---|---|
| **Developer** | Runs, changes and operates the code and the server | [Developer](#developer) |
| **Admin** | A signed-in user with the `ADMIN` role; reads the reports, does support from the server | [Admin](#admin) |
| **Customer** | Anyone who signs up to find jobs and apply | [Customer](#customer) |
| **Agent** | The parts of JobPilot that act on their own, within limits the customer or operator set | [Agents](#agents) |

---

## Developer

### 1. Set up and start (Fedora)

```bash
node --version       # needs 24 or newer; if older: curl -fsSL https://fnm.vercel.app/install | bash && fnm install 24 && fnm use 24
sudo dnf install -y git chromium python3          # Chromium is the browser the worker fills forms in
corepack enable && corepack prepare pnpm@10.18.3 --activate
git clone https://github.com/saturnarians/Jobpilot.git && cd Jobpilot
pnpm install --frozen-lockfile && cp .env.example .env   # pnpm install also sets up the Python packages (.venv)
pnpm doctor          # what's missing, with the fix for each line

pnpm dev             # terminal 1: API and pages on http://127.0.0.1:3000
pnpm dev:worker      # terminal 2: reads job pages, fills forms, scores, runs the pipeline and the match coach
pnpm collect         # one pass of the job collector (add --loop 900 to keep it running)
```

Without email settings, sign-up shows a **development link** to verify your email, so you don't need SMTP locally. Make yourself an admin with `pnpm admin users role you@example.com ADMIN`. Full detail, including a production rehearsal in Docker on your laptop: [run-locally.md](run-locally.md).

**Before you push:**

```bash
pnpm test            # all unit and integration tests (Chrome tests skip if Chrome is missing)
pnpm typecheck && pnpm check
pnpm sim:users       # if you touched search or scoring: compare against the numbers in simulated-users.md
```

CI runs the same plus PostgreSQL, the production image, dependency and secret scans, CodeQL, and the live checks (security scan, accessibility, load): [security-checks.md](security-checks.md).

**On a server (production):** [deploy-without-domain.md](deploy-without-domain.md). In short:

```bash
sh deploy/init.sh                                     # generates secrets into deploy/.env.production
C="docker compose -f deploy/compose.production.yml --env-file deploy/.env.production"
$C up -d --build
./deploy/setup.sh                                     # once: legal details, backups, alive-checks, alerts
```

On the server, every `pnpm admin …` command in this guide is run as `$C exec api node --experimental-strip-types apps/admin-cli/src/main.ts <command>`.

### 2. Observe: is it fast, and is it working?

| Question | Where to look | Detail |
|---|---|---|
| Is every module working right now? | `/admin` (Health), or `pnpm admin status` | [monitoring.md](monitoring.md) |
| How fast are requests? Is memory growing? | Grafana dashboard *JobPilot overview*: p95 latency per module, errors, queue depth, heartbeats, memory | [monitoring.md](monitoring.md#2-metrics-dashboards-and-alerts-on-the-server) |
| Is a queue backing up? | `/admin/queues`: waiting, oldest waiting, stuck, failed in 24 h | |
| What broke, and where in the code? | Sentry or GlitchTip error reports (messages redacted) | [monitoring.md](monitoring.md#3-error-reports-optional) |
| Where do people get stuck on a page? | PostHog session replays (opt-in per person, all text masked) | [session-replay.md](session-replay.md) |
| Do people come back? Do they get matches? | `/admin/users`, `/admin/results`, `pnpm admin retention`, `pnpm admin matches` | [monitoring.md](monitoring.md#matches) |

Open Grafana, Prometheus and Alertmanager through an SSH tunnel; they never listen on the internet:

```bash
ssh -L 3300:127.0.0.1:3300 -L 9090:127.0.0.1:9090 -L 9093:127.0.0.1:9093 you@server
# Grafana http://localhost:3300
```

**Measure performance yourself.** CI's load test is a regression alarm, not your capacity. To find what your server handles, run k6 from another machine, off-peak, with a test account, and raise `VUS` until a threshold fails:

```bash
docker run --rm -v "$PWD/scripts/load:/s:ro" -e BASE_URL=https://jobs.example.com \
  -e EMAIL=loadtest@example.com -e PASSWORD='…' -e VUS=50 -e DURATION=3m grafana/k6:1.7.0 run /s/k6-browse.js
```

Targets: p95 under 500 ms for the API and 300 ms for pages, under 1% errors. In CI, with 5,000 jobs, it was 21 ms and 10 ms.

**Many users at once, on your own machine (`pnpm load:users`).** k6 above uses one test account. To see what thousands of *different* signed-in users do, use a simulator database. It's free, runs on Fedora, and never touches real data:

```bash
pnpm sim:users --users 5000 --jobs 10000 --keep     # ~20 min; prints "Database kept: /tmp/jobpilot-sim-…/sim.sqlite"
pnpm load:users --db /tmp/jobpilot-sim-…/sim.sqlite --users 100 --seconds 60
```

Raise `--users` (100 → 500 → 1,000 → 5,000) until the last line says **Overloaded**: that is your ceiling. Add `--think-min 5 --think-max 15` for a realistic reading pace, and `--out result.json` to keep the numbers for comparison after a fix. It refuses any database that has a non-simulator user, and removes the sessions it created. On 2 vCPU with 10,000 jobs, one API process answers about 1,000 requests a second (it was 65 before indexed search): 5,000 users at a realistic pace get answers in 3 ms with no failures. Details, options and the baseline: [load-testing.md](load-testing.md).

### 3. Reliable: when something breaks, you hear first, and you can recover

- **Alerts come to you.** Outside pings (healthchecks.io, free) catch "the whole server is down". Prometheus alerts go to Telegram: API or a module down, worker silent or a loop stuck, queue backlog or failures, error rate, slow requests, disk filling, no recent backup. Test them once: `$C stop worker`, and Telegram should tell you within about 5 minutes.
- **Restarts are automatic.** Docker restarts a process that fails `/health`, and doesn't send traffic until `/ready` passes. Queues live in the database with leases, so a job that was mid-way when a process died is picked up again; nothing is lost on restart.
- **Backups you have actually restored.** Encrypted nightly backups (restic to Cloudflare R2, free up to 10 GB). Practise monthly, it takes 2 minutes: `$C run --rm backup drill`. See [backups.md](backups.md).
- **Uploads are scanned.** CVs go through ClamAV before they're written; in production a scanner outage refuses uploads rather than accepting unscanned files ([virus-scanning.md](virus-scanning.md)).
- **Runbook** for the bad day: [production-runbook.md](production-runbook.md).

### 4. Scale: grow on evidence, in order

One server goes a long way: no load balancer, Redis or Kubernetes until monitoring shows the need. Each step and its signal is in [scaling.md](scaling.md). Before and after each step, re-run `pnpm load:users` with the same settings and compare:

1. **A bigger server**, when memory or CPU alerts fire.
2. **More worker lanes** (`JOBPILOT_PREFILL_CONCURRENCY`, `JOBPILOT_WORKER_CONCURRENCY`), when queues back up but RAM is free.
3. **PostgreSQL**, when SQLite locks or database latency over 500 ms show up.
4. **A second API instance behind Caddy**, after step 3, when API CPU stays above 70%.
5. **Workers on other machines**, when one machine can't run enough browsers.
6. **Redis**, only with measured evidence.

**Scaling users, not just servers: the match coach.** More users means more people who quietly get nothing and leave. Nobody can check thousands of accounts by hand, so an agent does it: every hour the worker finds customers whose searches matched nothing for a week and **suggests** one change (*"Lower the minimum on 'Backend' to 6/10: that would have matched 4 jobs"*). The customer presses **Apply** or **No thanks**; nothing changes without them. Watch its effect on `/admin` → *Matches*: suggestions offered, applied, declined. How it decides: [match-coach.md](../features/match-coach.md).

Before changing search or scoring, measure on simulated users (free, about 20 s): `pnpm sim:users`. With seed 42, the coach brings users with zero matches from 25% to 13% if everyone presses Apply, without lowering precision ([simulated-users.md](simulated-users.md)).

---

## Admin

An admin is a customer account with the `ADMIN` role. Your own job search works like anyone's; on top of that:

| Who | How they get in | What they can do |
|---|---|---|
| **Admin** | A user whose role is `ADMIN` | Everything a customer can, in their own account, **plus** the read-only reports: `/admin` and `/api/v1/admin/*`. An admin can also open a lower-ranked account for 30 minutes to help ([support-access.md](support-access.md)), and switch [agents](../features/agents.md) off. |
| **Superadmin** | A user whose role is `SUPERADMIN` | Everything an admin can, **plus** adding and removing admins on `/admin/accounts`, confirming their password each time, opening admins' accounts, and reading sensitive answers during support access. |
| **Operator** | Shell access to the server | `pnpm admin`: change roles, verify, suspend, change plans, export or delete accounts, and all the reports. Every change is recorded in the audit log. |
| **Script** | `JOBPILOT_ADMIN_TOKEN`, sent with a signed-in session | The same read-only reports, for automation. |

### Reports (read-only)

The quickest way is the **Admin pages**: open `/admin`, or click *Admin* in the menu (the link shows only for admins). The tabs are Health and Queues (both refresh every minute), Users, Results (matches and form filling), Job sources, Agents, Accounts and Audit log. Anyone else who opens `/admin` sees "This page is for admins" and no data, because the pages load everything from the admin API, which checks the role on every request.

| Question | Command | API (signed in as an admin) |
|---|---|---|
| Is everything working? | `pnpm admin status` | `GET /api/v1/admin/status` |
| Do users come back? | `pnpm admin retention --weeks 8` | `GET /api/v1/admin/retention` |
| How many matches do users get, and is the coach helping? | `pnpm admin matches --days 7` | `GET /api/v1/admin/matches` |
| How well does form filling work? | `pnpm admin accuracy --days 30` | `GET /api/v1/admin/accuracy` |
| Are job sources healthy? | `pnpm admin sources health` | `GET /api/v1/admin/job-sources/health` |
| Which boards did pasted links suggest, and which need my decision? | `pnpm admin sources suggestions --status NEEDS_REVIEW`, then `approve` or `reject` ([job sources](../features/job-sources.md#sources-suggested-by-pasted-links)) | – |
| Who changed what? | `pnpm admin audit --limit 50` | `GET /api/v1/admin/audit-log` |

All reports show totals only; none show another user's CV, answers or applications. Seeing those takes support access, with a reason the user can read.

### Support (on the server, each recorded in the audit log)

Apart from support access, agent switches and adding or removing admins, changes stay off the Admin pages on purpose: one that can lock someone out or delete their data should need access to the server, not just a stolen admin session in a browser.

| Task | Command |
|---|---|
| Find someone | `pnpm admin users list --search ada` · `pnpm admin users show ada@example.com` |
| They never got the verification email | `pnpm admin users verify ada@example.com --reason "confirmed by phone"` |
| Stop an abusive account (signs them out everywhere) | `pnpm admin users suspend ada@example.com --reason "spam applications"` · `users unsuspend …` |
| Give or remove Pro | `pnpm admin users set-plan ada@example.com PRO --reason "partner pilot"` |
| A data request by email | `pnpm admin users export ada@example.com --out ./ada.json` |
| Delete on request | `pnpm admin users delete ada@example.com --confirm ada@example.com` |

### Add an admin

The person signs up on the site and verifies their email first. Then either:

- **In the browser (superadmins):** `/admin/accounts` → *Admins*: type their email and **your** password, then press *Make admin* or *Remove admin*. The password is asked on every change, so a stolen session alone can't promote anyone. Superadmins who only use Google type their own email instead, within 15 minutes of signing in.
- **On the server:** `pnpm admin users role them@example.com ADMIN` (or `USER` to remove). `pnpm admin admins list` shows everyone with admin access.

Roles are read on every request, so a change takes effect at once. Every change is in `pnpm admin audit`, with who made it and when.

**Superadmins are made only on the server:** `pnpm admin users role you@example.com SUPERADMIN`. The browser can't add, demote or remove one, so a web attacker can't lock you out. JobPilot refuses to demote or suspend the **last** superadmin, or the last admin when there is no superadmin.

**The admin token** (`JOBPILOT_ADMIN_TOKEN`, generated by `deploy/init.sh`) is for scripts calling the read-only reports. It doesn't make anyone an admin, works only alongside a signed-in session, and should never be shared. Prometheus uses its own, narrower `JOBPILOT_METRICS_TOKEN`.

---

## Customer

1. **Sign up** at `/signup` with email and password, or *Continue with Google*. Verify your email with the link sent to you.
2. **Add your CV** (`/resume/cv`): upload a PDF or Word file (scanned for viruses), or type it in at `/resume`; check the facts JobPilot extracted. **Matching needs this:** with an empty CV, JobPilot has nothing to judge fit on and your dashboard will ask for it.
3. **Find jobs** (`/jobs`): search and filter, or describe the job you want in a chat (`/jobs/chat`), and save it as a search. Saved searches are scored every few hours; good matches appear under **Recommended for you** and in your queue. Everyday words work: "finance" also finds "Financial Analyst".
4. **No matches?** Your dashboard says why: no CV, a search that finds almost nothing, or a best fit below your minimum. It may also suggest one change, such as a lower minimum or dropping a city filter. **Apply** makes it; **No thanks** leaves your search as it is.
5. **Apply:** open a job, or paste any job link at `/launch`. JobPilot reads the page, checks your fit, drafts a tailored CV, cover letter and answers, and can fill the application form. **You review everything and press submit yourself.** For a hands-off flow, see [Agents](#agents).
6. **Chrome extension:** connect it from the side panel. It fills forms on sites where you're signed in yourself (Workday, LinkedIn Easy Apply…). JobPilot never stores those sites' passwords.
7. **Warm intro:** on an application, find the hiring contact named in the posting and draft a short note **you** send.
8. **Your data** (`/account/data`; plan at `/account`): download everything (JSON), delete your account (immediate), manage your plan. Screen recordings are off unless you press *Allow recordings*; change it any time from *Screen recordings* in the page footer.

---

## Agents

The parts of JobPilot that act without a click each time. Each one has an off switch, a daily limit, and a line it never crosses.

| Agent | What it does | Turned on by | Limits | Never |
|---|---|---|---|---|
| **Scorer** | Scores new jobs against each saved search, queues the ones that clear the customer's minimum | The customer saving a search | Every 6 h per user (`JOBPILOT_RECOMMENDATIONS_INTERVAL_MINUTES`); AI scores capped per user per day (`JOBPILOT_AI_SCORES_PER_USER_PER_DAY`, default 50); rules scoring when no AI is configured | Spends AI calls on an empty CV |
| **Match coach** | Finds customers with no matches for a week and suggests one search change | Always on in the worker; nothing changes until the customer presses Apply | One suggestion per user per week; never suggests a minimum below 5/10; open suggestions expire after 14 days | Changes a search on its own |
| **Pipeline** | Prepares queued jobs (reads the page, drafts materials) and fills forms | The customer, per saved search, with consent | `JOBPILOT_AUTO_PREPARE_PER_USER_PER_DAY` (20), `JOBPILOT_AUTO_FILL_PER_USER_PER_DAY` (10), and the plan's monthly fills | Submits, unless the operator turned on automatic submission and every gate passes ([autopilot.md](../features/autopilot.md)) |
| **Form filler** (server browser or Chrome extension) | Fills application forms from the customer's own facts | A fill request (customer, pipeline or extension) | Browsers at once: `JOBPILOT_PREFILL_CONCURRENCY` (1) | Answers sensitive or equal-opportunity questions, solves CAPTCHAs, or stores logins for job sites |
| **AI model** | Drafts CVs, cover letters, answers, warm-intro notes; scores fit | The operator configuring a provider | A shared daily budget plus a per-user share, kept across restarts ([ai-budget.md](ai-budget.md)); the privacy policy lists the provider | Sees contact details when scoring (only titles, skills and a short summary) |

**Watching the agents** (developer or admin):

- **Are they running?** `/admin` and `/admin/queues` (*Background processes*): every worker loop reports a heartbeat, and a loop stuck for 15 minutes raises an alert.
- **Are they doing good work?** `/admin/results` → *Form filling* (how many fields were filled and correct), *Matches* (median, zero-match users, coach suggestions applied or declined).
- **What did they do?** The worker logs one JSON line per pass (`recommendations_pass`, `pipeline_advanced`, `match_coach_sweep`), without job URLs, page content or personal data: `$C logs -f worker worker-ai worker-browser` (scoring is in `worker-ai`, form filling in `worker-browser`; [worker-roles.md](worker-roles.md)).
- **Stop one:** `/admin/agents`, for everyone or for one user ([agents.md](../features/agents.md)). Or set `JOBPILOT_RECOMMENDATIONS_INTERVAL_MINUTES=0` (scoring), or the pipeline caps to `0`, and restart the worker. Customers can switch the pipeline off per search themselves.

---

## Is JobPilot multi-tenant?

**Yes, in the data layer; no, in the team sense.**

- Every sign-up creates its own **tenant** (a private workspace) with exactly one user. Every row of personal data carries both `tenant_id` and `user_id`, and every query filters on both. One deployment and one database serve everyone: the common *pooled* SaaS model.
- **Shared on purpose:** the job catalogue (public jobs from official APIs). Each customer's saved jobs, scores, suggestions and applications are theirs alone.
- **Enforced by tests:** each feature has its own isolation tests, and `tests/tenant-isolation.integration.test.ts` tries every route that takes an id with another account's ids.
- **Not built (yet): teams.** No invitations, shared workspaces, per-workspace admins or company billing. `ADMIN` is a platform role for whoever runs JobPilot.

**Trade-off:** pooled tenancy is cheap and simple (one database, one backup, one migration), but isolation depends on the application code being right, which is why the cross-account sweep runs on every change. If you later serve organisations, add a membership table with per-workspace roles and, after moving to PostgreSQL, row-level security.

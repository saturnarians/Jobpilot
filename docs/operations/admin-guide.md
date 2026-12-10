# Running JobPilot: users, admins, and adding an admin

## Who can do what

| Who | How they get in | What they can do |
|---|---|---|
| **User** | Signs up at `/signup` (email or Google) | Everything in their own account: CV, profile, job search, applications, extension, data export, account deletion. Sees nothing of anyone else's. |
| **Admin** | A user whose role is `ADMIN` | Everything a user can, in their own account, **plus** the read-only admin reports in the API: status, retention, fill accuracy, job sources, audit log. An admin can't open other users' CVs or applications in the app. |
| **Operator** | Shell access to the server | The `pnpm admin` command: change roles, verify, suspend, change plans, export or delete accounts, and all the reports. Every change is recorded in the audit log. |
| **Script** | `JOBPILOT_ADMIN_TOKEN`, sent with a signed-in session | Same read-only admin reports, for automation. |

There's **no admin web panel**: support actions are done with `pnpm admin` on the server, on purpose (below). The dashboard shows admins a link to the audit log.

## Start it

**On your Fedora laptop (development):**

```bash
pnpm install && cp .env.example .env
pnpm dev            # API and pages on http://127.0.0.1:3000
pnpm dev:worker     # second terminal: reads job pages, fills forms, scores, runs the pipeline
pnpm collect        # one pass of the job collector (add --loop 900 to keep it running)
pnpm doctor         # what's missing in your setup
```

Without email settings, sign-up shows a **development link** to verify your email, so you don't need SMTP locally. Full detail: [run-locally.md](run-locally.md).

**On a server (production):** [deploy-without-domain.md](deploy-without-domain.md). In short: `sh deploy/init.sh`, then

```bash
C="docker compose -f deploy/compose.production.yml --env-file deploy/.env.production"
$C up -d --build
```

Then run the owner setup once: `./deploy/setup.sh` ([setup-wizard.md](setup-wizard.md)).

On the server, every `pnpm admin …` below is run as:

```bash
$C exec api node --experimental-strip-types apps/admin-cli/src/main.ts <command>
# for example:  $C exec api node --experimental-strip-types apps/admin-cli/src/main.ts status
```

## As a user

1. **Sign up** at `/signup` with email and password, or *Continue with Google*. Verify your email with the link sent to you.
2. **Resume** (`/resume`): upload a CV (PDF or Word, scanned for viruses) or fill in the editor; check the facts JobPilot extracted.
3. **Find jobs** (`/jobs`): search and filter, or *describe the job you want in a chat* (`/jobs/chat`) and save it as a search. Saved searches are scored every few hours; matches appear under **Recommended for you**.
4. **Apply:** open a job, or paste any job link at `/launch`. JobPilot reads the page, checks your fit, drafts a tailored CV, cover letter and answers, and can fill the application form. **You review everything and press submit yourself.** For a hands-off flow, switch on preparation (and optionally filling) for a saved search, with consent.
5. **Chrome extension:** connect it from the side panel. It fills forms on sites where you're signed in yourself (Workday, LinkedIn Easy Apply…). JobPilot never stores those sites' passwords.
6. **Warm intro:** on an application, find the hiring contact named in the posting and draft a short note you send yourself.
7. **Your data** (`/account`): download everything (JSON), delete your account (immediate), manage your plan.

## As an admin

Sign in as normal. Your own job search works like any user's. Admin work:

**Reports** (read-only). The quickest way is the **Admin page**: open `/admin`, or click *Admin* on your dashboard (the link shows only for admins). It shows all six reports below on one page and refreshes the health section every minute. Anyone else who opens `/admin` sees "This page is for admins" and no data, because the page loads everything from the admin API, which checks your role on every request.

The same reports from the server's command line, or as JSON:

| Question | Command | API (signed in as an admin) |
|---|---|---|
| Is everything working? | `pnpm admin status` | `GET /api/v1/admin/status` |
| Do users come back? | `pnpm admin retention --weeks 8` | `GET /api/v1/admin/retention` |
| How many matches do users get? | `pnpm admin matches --days 7` | `GET /api/v1/admin/matches` |
| How well does form filling work? | `pnpm admin accuracy --days 30` | `GET /api/v1/admin/accuracy` |
| Are job sources healthy? | `pnpm admin sources health` | `GET /api/v1/admin/job-sources/health` |
| Who changed what? | `pnpm admin audit --limit 50` | `GET /api/v1/admin/audit-log` |

All reports show totals only; none show another user's CV, answers or applications.

**Support** (on the server, each recorded in the audit log). These stay off the Admin page on purpose: a change that can lock someone out or delete their data should need access to the server, not just a stolen admin session in a browser.

| Task | Command |
|---|---|
| Find someone | `pnpm admin users list --search ada` · `pnpm admin users show ada@example.com` |
| They never got the verification email | `pnpm admin users verify ada@example.com --reason "confirmed by phone"` |
| Stop an abusive account (signs them out everywhere) | `pnpm admin users suspend ada@example.com --reason "spam applications"` · `users unsuspend …` |
| Give or remove Pro | `pnpm admin users set-plan ada@example.com PRO --reason "partner pilot"` |
| A data request by email | `pnpm admin users export ada@example.com --out ./ada.json` |
| Delete on request | `pnpm admin users delete ada@example.com --confirm ada@example.com` |

Monitoring and alerts: [monitoring.md](monitoring.md).

## Add an admin

Admins are made **only from the server's command line**, never from the web app. A web "make admin" button is exactly what an attacker who took over one admin session would use first; keeping it on the server means promoting someone needs server access.

**The first admin** (right after deployment):

1. Sign up on the site with your own email, and verify it.
2. On the server:
   ```bash
   $C exec api node --experimental-strip-types apps/admin-cli/src/main.ts users role you@example.com ADMIN
   ```
3. Reload the dashboard: the role is read on every request, so it takes effect at once and the admin link appears. Removing a role or suspending someone is just as immediate.

**Another admin:** they sign up and verify first, then you run the same command with their email.

**Remove an admin:** `users role them@example.com USER`. JobPilot refuses to demote or suspend the **last** admin, so you can't lock yourself out.

Every role change is in `pnpm admin audit`, with who made it (`cli:<server user>`) and when.

**The admin token** (`JOBPILOT_ADMIN_TOKEN`, generated by `deploy/init.sh`) is for scripts calling the read-only admin reports. It doesn't make anyone an admin, works only alongside a signed-in session, and should never be shared. Prometheus uses its own, narrower `JOBPILOT_METRICS_TOKEN`.

## Is JobPilot multi-tenant?

**Yes, in the data layer; no, in the team sense.**

- Every sign-up creates its own **tenant** (a private workspace) with exactly one user. Every row of personal data carries both `tenant_id` and `user_id`, and every query filters on both. One deployment and one database serve all users. This is the common *pooled* SaaS model: shared database, shared schema, a tenant column on every row.
- **Shared on purpose:** the job catalogue (public jobs from official APIs) is the same for everyone. Each user's saved jobs, scores and applications are theirs alone.
- **Enforced by tests,** not just by convention:
  - each feature has its own isolation tests;
  - `tests/tenant-isolation.integration.test.ts` tries every route that takes an id with another account's ids;
  - the account export must stay byte-for-byte unchanged.
- **Not built (yet): teams.** There are no invitations, shared workspaces, per-workspace admins, or company billing. `ADMIN` is a platform role for whoever runs JobPilot, not a "workspace owner".

**Trade-off:** pooled tenancy is cheap and simple (one database, one backup, one migration), but isolation depends on the application code being right. That's why the cross-account sweep runs on every change. If you later serve organisations (a careers service, a bootcamp, recruiters), the groundwork is there: `tenant_id` is already on every row. You'd add a membership table with per-workspace roles. After moving to PostgreSQL, you'd also add row-level security, so the database itself refuses cross-tenant reads even if a query forgets its filter.

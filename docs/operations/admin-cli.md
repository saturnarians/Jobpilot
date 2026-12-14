# Admin CLI (`pnpm admin`)

The operator CLI for JobPilot. It runs on the machine that holds the database, with the same environment as
the API, and talks to SQLite directly. It needs no web session, so it works when no web admin exists yet
(bootstrap) or when every admin is locked out (recovery).

Every change is written to `admin_audit_log` with actor `cli:<OS user>`, in the same transaction as the change.

## Commands

```bash
pnpm admin users list [--search ada] [--limit 50] [--json]
pnpm admin users show <email|id> [--json]
pnpm admin users role <email|id> USER|ADMIN|SUPERADMIN
pnpm admin admins list [--json]
pnpm admin users suspend <email|id> --reason "abuse report #12"
pnpm admin users unsuspend <email|id>
pnpm admin users set-plan <email|id> FREE|PRO --reason "beta tester"
pnpm admin users export <email|id> --out ./ada-export.json
pnpm admin users delete <email|id> --confirm ada@example.com
pnpm admin applications list <email|id> [--json]
pnpm admin applications mark <email|id> <job-url|application-id> applied|failed [--title T --company C]
pnpm admin recommendations run <email|id> [--min-score N] [--json]
pnpm admin recommendations list <email|id> [--min-score N] [--limit N] [--json]
pnpm admin pipeline run <email|id> [--json]
pnpm admin accuracy [--days 30] [--json]
pnpm admin sources health [--json]
pnpm admin sources suggestions [--status STATUS] [--limit N] [--json]   # boards behind pasted job links
pnpm admin sources approve <key> [--reason TEXT]   # a board waiting for review; checked on the next pass
pnpm admin sources reject <key> [--reason TEXT]    # stops collecting it and hides its jobs now
pnpm admin audit [--limit 50] [--json]
```

Where it runs:

- **Fedora workstation (local dev):** `pnpm admin users list` from the repository. `.env` is loaded if present.
- **Docker Compose:** `docker compose exec api node --experimental-strip-types apps/admin-cli/src/main.ts users list`.
  This uses the container's environment and volume, so it targets the same database and CV store as the API.

## Making the first superadmin

1. Sign up through the web app (password or Google).
2. `pnpm admin users role you@example.com SUPERADMIN`
3. Sign in again or reload. Roles are read on every request, so no restart is needed.

## Safety rules built in

| Command | Guard |
|---|---|
| `role`, `suspend` | Refuses to remove the last active superadmin, or the last admin when there is no superadmin (`LAST_ADMIN`). |
| `suspend` | `--reason` is required and kept in the audit log. Sessions and extension tokens are revoked. Unsuspending does not revive them. |
| `set-plan` | Refused when billing is off (everyone is SELF_HOSTED) and while a live Paystack subscription exists, so a manual change never fights the webhook. `--reason` required. |
| `export` | Writes the file with mode 600 and never overwrites. The file holds the user's CVs and decrypted answers, so it needs `JOBPILOT_DATA_ENCRYPTION_KEY`. Delete it once it has been handed over. |
| `delete` | The user's email must be repeated with `--confirm`. Admins must be demoted first. The audit entry keeps the opaque user id. |

## Trade-offs

- **Direct database access instead of an HTTP admin API.** There is nothing extra to expose or secure on the
  network, and recovery works when the web side cannot. The cost: it must run where the database is. This
  holds while JobPilot is single-instance SQLite (ADR-0002). A Postgres deployment can keep the CLI as long as
  it runs with database credentials.
- **The OS user name as the actor.** It is useful on a shared server. It is not proof of identity; anyone with
  shell access to the database can also edit it directly.

## Recording outcomes by hand

`applications mark` records what happened outside JobPilot:

- **By job URL:** finds the collected job by its apply or source link, records the application, and marks the job
  APPLIED on the user's saved list.
- **By application id:** updates that application. Use this to settle a "submission not confirmed" application
  after checking the email inbox.
- **A job JobPilot never collected:** add `--title` and `--company`.

Marking the same job again updates the existing application instead of creating a second one. Every mark is
audited.

## Checking a setup

`pnpm doctor` checks Node, the database and its schema, file storage, the encryption key, email, the AI model,
sign-in, Chrome, the job collector, billing and the theme. It prints a fix for each problem and exits 1 if
anything is broken. Add `--network` to also log in to SMTP and reach a local model server; neither costs
anything. In Docker: `docker compose … exec api node --experimental-strip-types scripts/doctor.ts`.

## Recommendations

`recommendations run` scores the user's saved searches now, the same pass the worker runs every few hours, and queues jobs at or above `--min-score` (otherwise each search's own minimum). AI scores count toward the user's daily cap. Each run is audited as `recommendations.run`. `recommendations list` shows the best-scored jobs; a `~` after the score marks a word-matching estimate. See [recommendations](../features/recommendations.md).

## Pipeline

`pipeline run` moves a user's opted-in queue forward now: it prepares queued jobs, then requests form fills for jobs that are ready, within the same daily caps as the worker. The page reading and form filling themselves happen in `pnpm worker`. Each run is audited as `pipeline.run`. See [pipeline](../features/pipeline.md).

## Accuracy

`accuracy` shows form-fill coverage and reviewed accuracy across all users. It's broken down by portal, and by employer site only where at least 3 users filled forms there; smaller sites are folded together. It contains no user ids or values. See [fill accuracy](../features/fill-accuracy.md).

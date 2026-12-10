# Owner setup wizard

After `deploy/init.sh` has created `deploy/.env.production` and the site is running, one command does the owner's setup. It asks only for what you alone can provide, writes the settings files, restarts what needs restarting, and proves each part works:

```bash
./deploy/setup.sh
```

| Step | What it asks | What it does |
|---|---|---|
| 1. Legal | your legal name, privacy email, address and DPO email (both optional) | fills in `/privacy` and `/terms` ([legal.md](legal.md)) |
| 2. Backups | Cloudflare R2 account ID, bucket, access key and secret | writes `deploy/.env.backup` (only the backup container reads it), **generates the backup password and shows it once** for your password manager |
| 3. Pings | the three healthchecks.io ping URLs | worker, collector and backup alive-checks ([monitoring.md](monitoring.md)) |
| 4. Alerts | a Telegram bot token from @BotFather, an optional alert email | checks the token, **finds your chat automatically** once you message the bot, generates the metrics token and the Grafana password (shown once), generates the Alertmanager config |
| 5. Apply | — | restarts JobPilot, runs the **first backup and a restore drill**, starts Prometheus, Alertmanager and Grafana, and sends a **test alert** through Alertmanager to your phone |

It ends with what's set up and what's still yours to do (a lawyer's review, NDPC registration).

**Run part of it:** `./deploy/setup.sh legal | backups | pings | alerts`. **Check without changing anything:** `./deploy/setup.sh check` shows the status report, runs a backup drill and sends a test alert.

**Safe to run again.** Current values are offered as defaults (Enter keeps them). Two values are never replaced once set:
- the **backup password**, which would lock you out of existing backups;
- the **metrics token**, which stays the same on both sides.

Typed secrets are never echoed or printed. All three files are written with mode `600`. Values with spaces or `#` are single-quoted so both Docker Compose and the shell read them the same way. A single quote in a name becomes `’`.

**Without a terminal** (automation): give every answer as an environment variable of the same name. Examples:
- `JOBPILOT_OPERATOR_NAME`, `JOBPILOT_PRIVACY_EMAIL`
- `R2_ACCOUNT_ID`, `R2_BUCKET`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, or `RESTIC_REPOSITORY` for other storage
- `JOBPILOT_HEARTBEAT_URL_WORKER`
- `ALERT_TELEGRAM_BOT_TOKEN`, `ALERT_TELEGRAM_CHAT_ID`, `ALERT_EMAIL_TO`

Add `JOBPILOT_SETUP_NO_APPLY=1` to write the files without starting anything.

Tested in `tests/setup-wizard.test.ts` with stand-in `docker` and `curl`: the files and their permissions, quoting, re-runs, validation, and the order of the apply steps.

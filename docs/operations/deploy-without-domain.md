# Deploy to production without a domain name

Rehearse on your laptop first (stage 3 of docs/operations/run-locally.md tests real email in production mode).

This guide runs real production: HTTPS, real emails, production security settings, and no development
shortcuts. It needs one Linux server and no domain. When you buy a domain later, you change one line.

```
Internet ──443──▶ Caddy (automatic HTTPS) ──▶ API ──┐
                                                    ├── SQLite + CV files (Docker volumes)
                                         worker ────┤   (Chromium for form prefill)
                                      collector ────┘   (325 job sources, every 15 min)
Account emails ──SMTP──▶ Gmail (or Brevo)
```

## What replaces the domain

| Need | Without a domain | Why it works |
|---|---|---|
| A hostname | `203-0-113-5.sslip.io` (your IP with dashes) | sslip.io is a free public DNS service: that name resolves to 203.0.113.5. No signup. |
| HTTPS certificate | Caddy gets one from Let's Encrypt for that name | Let's Encrypt can verify it like any other hostname. Since January 2026 it can also certify a bare IP (6-day certificates, renewed automatically). |
| Sending email | A Gmail address with an App Password, over SMTP | Gmail signs mail as gmail.com, so you need no DNS records of your own. Free Gmail allows about 500 messages a day. |
| Google sign-in | Register `https://203-0-113-5.sslip.io/api/v1/auth/google/callback` | Google does not accept bare IP addresses as redirect addresses; an sslip.io hostname works. |

**Trade-offs, and why a domain is still worth buying later:**

- The sslip.io name changes if the server's IP changes. Use a static or reserved IP.
- sslip.io is a third-party DNS service. If it is down, new visitors cannot resolve the name.
- Mail from a personal Gmail address looks less official. If the account is flagged, sending stops for up to 24 hours.

With your own domain: set `JOBPILOT_HOSTNAME=jobs.example.com`, update `APP_ORIGIN`, add the new Google redirect
address, and restart. You can later move email to Brevo or another provider that signs for your domain.

## 1. A server

You need Linux, Docker, at least 2 GB RAM (Chromium uses most of it), a public IPv4 address, and ports 80 and
443 open.

- **Free:** Oracle Cloud Always Free, Ampere A1 (Arm). 2 OCPUs and 12 GB as of 2026. Capacity is often short in
  popular regions, so try another region if creation fails. Oracle's Ubuntu images also block ports with
  iptables, so open 80 and 443 there as well as in the VCN security list.
- **Cheap:** any small VPS with 2 GB or more. The image builds for both x86-64 and Arm.

Install Docker Engine with the Compose plugin, then clone the repository on the server.

On Fedora (for example a Fedora Cloud VM, or rehearsing on your own machine):

```bash
sudo dnf install -y dnf-plugins-core
sudo dnf config-manager addrepo --from-repofile=https://download.docker.com/linux/fedora/docker-ce.repo
sudo dnf install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker
sudo firewall-cmd --permanent --add-service=http --add-service=https && sudo firewall-cmd --reload
```

## 2. A Gmail App Password (2 minutes)

1. Use a Gmail account for JobPilot. A separate one is best, so a problem never touches your personal mail.
2. Turn on 2-Step Verification for it.
3. Open https://myaccount.google.com/apppasswords, create one named "JobPilot", and copy the 16 characters.

Changing that Google account's password revokes the App Password. Create a new one and update
`SMTP_PASSWORD` when that happens.

## 3. Configure

```bash
./deploy/init.sh
```

The script:

- detects the public IP and builds the sslip.io hostname
- asks for your email (for Let's Encrypt) and the Gmail details
- generates `JOBPILOT_DATA_ENCRYPTION_KEY` and `JOBPILOT_ADMIN_TOKEN`
- writes `deploy/.env.production` with owner-only permissions

It never overwrites an existing file. Back that file up somewhere safe, such as a password manager. Without the
encryption key, saved sensitive answers cannot be read.

## 4. Start

```bash
docker compose -f deploy/compose.production.yml --env-file deploy/.env.production up -d --build
docker compose -f deploy/compose.production.yml --env-file deploy/.env.production logs -f caddy   # watch the certificate arrive
```

Then:

1. Open `https://<hostname>/signup`, create your account, and click the link in the email.
2. Make yourself admin:
   ```bash
   docker compose -f deploy/compose.production.yml --env-file deploy/.env.production exec api \
     node --experimental-strip-types apps/admin-cli/src/main.ts users role you@example.com SUPERADMIN
   ```

## What production mode changes

| Area | Development | Production (this stack) |
|---|---|---|
| Verification and reset tokens | Shown on the page ("verify now") | Only emailed |
| Session cookie | No `Secure` flag | `Secure`, `HttpOnly`, `SameSite=Strict` |
| Browser POSTs | Origin checked when signed in | Origin checked on every browser POST, signed in or not (blocks login CSRF) |
| Rate limits | By connection address | By the client address Caddy saw (`JOBPILOT_TRUST_PROXY=1`), so one abuser cannot lock everyone out |
| Startup | Lenient | Refuses to start without email, `APP_ORIGIN`, the encryption key, or an absolute CV path |
| Containers | Writable, dev dependencies | Read-only root, no Linux capabilities, non-root, production dependencies only; only Caddy has public ports |

## Security notes

- **The worker's Chromium runs without its own sandbox** (`JOBPILOT_CHROME_DISABLE_SANDBOX=true`), because that
  sandbox needs user namespaces, which Docker's default seccomp profile blocks. The container is the boundary
  instead: non-root, no capabilities, read-only root, and no published ports. If you need both, run the worker
  with a seccomp profile that allows Chromium's sandbox.
- **The API port is never published.** `JOBPILOT_TRUST_PROXY=1` is only safe because nothing but Caddy can reach
  the API. The API also ignores `X-Forwarded-For` unless the connection comes from a private address.
- **Paystack webhooks** go to `https://<hostname>/api/v1/billing/webhook`. They are server-to-server, carry no
  Origin header, and are verified by signature.

## Operating it

- **Update:** `git pull`, then rerun the `up -d --build` command. Migrations run on start.
- **Back up:** stop the stack, then copy the `jobpilot_data` and `jobpilot_cvs` volumes plus `deploy/.env.production`.
  Restore drill: docs/operations/production-runbook.md.
- **Keep the `caddy_data` volume.** It holds the certificate and the Let's Encrypt account. Deleting it repeatedly
  can hit Let's Encrypt's rate limits.
- **Logs** rotate at 10 MB × 5 per container (`docker compose … logs api`).

## Not verified from the build environment

- The production image is built and started in CI (job `production-image`). It could not be built in the
  development sandbox, whose network blocks container registries.
- These were not exercised end to end: a real Let's Encrypt certificate for an sslip.io name, delivery through a
  real Gmail account, and Chromium's prefill inside the container on Arm. Check them on the first deploy, in that
  order (the `caddy` logs show the certificate).

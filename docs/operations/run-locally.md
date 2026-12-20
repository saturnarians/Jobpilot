# Run JobPilot locally, then in production

Four stages. Each one adds one new risk, so when something breaks you know which layer broke:

| Stage | Proves | Where |
|---|---|---|
| 1. Checks | The code works on your machine | Laptop |
| 2. Dev mode | The whole product flow | Laptop |
| 3. Production rehearsal | Production settings and real email | Laptop, in Docker |
| 4. Go live | HTTPS, the server, Chromium in the container | Server |

Commands are for Fedora. They work on other Linux distributions with their own package manager.

## 0. One-time setup

```bash
node --version   # needs 24 or newer
# If older: curl -fsSL https://fnm.vercel.app/install | bash && fnm install 24 && fnm use 24
sudo dnf install -y git chromium python3              # Chromium is the browser the worker fills forms in
corepack enable && corepack prepare pnpm@10.18.3 --activate
git clone https://github.com/saturnarians/Jobpilot.git && cd Jobpilot
pnpm install --frozen-lockfile               # also sets up .venv, the Python packages that read CVs and collect jobs
                                             # (skipped when CI or JOBPILOT_SKIP_PYTHON_INSTALL is set; rerun: pnpm python:install)
cp .env.example .env
```

In `.env`, set `JOBPILOT_CHROME_PATH=/usr/bin/chromium-browser`. `pnpm dev`, `pnpm dev:worker` and `pnpm admin`
read `.env` automatically. The database lives in `./.data/jobpilot.sqlite`; delete it to start fresh.

## 1. Checks

```bash
pnpm doctor                                  # what is set up, what is missing, how to fix it
pnpm typecheck && pnpm check && pnpm test
```

Expect every test to pass, with one long-standing skip. Optional and slower: `node scripts/instant-apply-browser-e2e.mjs`
drives a real Chromium through sign-up, verification, the dashboard and password reset.

## 2. Dev mode

Two terminals:

```bash
pnpm dev          # API and pages on http://localhost:3000
pnpm dev:worker   # job extraction, form-fill rehearsals, scoring and the pipeline (`pnpm worker --once` runs one pass and exits)
```

Walk through it:

1. **http://localhost:3000/signup**: create an account. Dev mode sends no email; the page shows a **"verify now"** link.
2. Sign in and open **/dashboard**.
3. Make yourself admin: `pnpm admin users role you@example.com SUPERADMIN`, then `pnpm admin users list` and `pnpm admin audit`.
4. **/resume**: fill your profile. **/launch**: paste a job posting URL. **/account**: plan; **/account/data**: export, delete.
5. Sign out, then try **Forgot password?** on the login page. It also has a dev link.
6. **Real jobs:** in a third terminal, run `source .venv/bin/activate`, then `pnpm collect`. A first pass over 325 sources
   takes a few minutes. Open **/jobs** to search, check fit, save, and prepare applications
   (docs/features/job-sources.md).

Optional extras:

- **AI drafting:** set `JOBPILOT_GEMINI_API_KEY` (free from Google AI Studio). Without it, templates are used.
- **Chrome extension:** `chrome://extensions` → Developer mode → Load unpacked → `apps/extension`.
- **Google sign-in:** needs a Google OAuth client with redirect `http://localhost:3000/api/v1/auth/google/callback`;
  see docs/features/google-sign-in.md.
- **Watch the form filler work:** `JOBPILOT_PREFILL_HEADFUL=true` opens a visible browser.

## 3. Production rehearsal (on your laptop)

This runs the real production image in production mode with **real emails**, just without Caddy/HTTPS. It is the
cheapest way to find email problems before paying for, or setting up, a server.

**Install Docker CE.** Fedora ships Podman by default; JobPilot's docs and scripts use Docker. Remove the `podman-docker` shim first if it is installed (`sudo dnf remove -y podman-docker`), or `docker` would still run Podman:

```bash
sudo dnf install -y dnf-plugins-core
sudo dnf config-manager addrepo --from-repofile=https://download.docker.com/linux/fedora/docker-ce.repo
sudo dnf install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker && sudo usermod -aG docker "$USER"   # then log out and back in
```

Trade-off: membership of the `docker` group is equivalent to root on that machine (any container can mount `/`). Fine on your own laptop; on a shared server, keep using `sudo docker`.

**Create a Gmail App Password.** Use a Gmail account for JobPilot (a separate one is best), turn on 2-Step
Verification, then create a password at https://myaccount.google.com/apppasswords.

**Configure and run.** Stop `pnpm dev` first, because both use port 3000:

```bash
cp .env.rehearsal.example .env.rehearsal   # git-ignored
pnpm -s data-key:generate                  # paste into JOBPILOT_DATA_ENCRYPTION_KEY
$EDITOR .env.rehearsal                     # SMTP_USER, SMTP_PASSWORD, EMAIL_FROM

docker build --target production -t jobpilot:production .
docker run --rm --name jobpilot-rehearsal --read-only --tmpfs /tmp --cap-drop ALL \
  --security-opt no-new-privileges:true -p 127.0.0.1:3000:3000 --env-file .env.rehearsal \
  -v jobpilot_rehearsal_data:/app/.data -v jobpilot_rehearsal_cvs:/app/.private/cvs jobpilot:production
```

**Check:**

- [ ] **http://localhost:3000/signup** → a **real email** arrives, and there is **no** "verify now" link on the page
- [ ] The link in the email verifies the account; sign in works
- [ ] **Forgot password?** → an email arrives → the new password works and the old one does not
- [ ] Signing up again with the same address sends the "someone tried to sign up" notice
- [ ] Admin CLI inside the container:
      `docker exec jobpilot-rehearsal node --experimental-strip-types apps/admin-cli/src/main.ts users list`
- [ ] Emails land in the inbox, not spam. If they land in spam, mark them "Not spam" once.

Use **localhost**, not 127.0.0.1. Production only accepts browser requests from `APP_ORIGIN` exactly, so the
same page on 127.0.0.1 gets "Request origin is not allowed".

Why this works without HTTPS: production sets `Secure` cookies, and browsers accept those on `http://localhost`.
On any other plain-HTTP address they would be dropped, which is why the real server uses Caddy.

**If email fails:** `docker logs jobpilot-rehearsal` shows `Account email failed` with an SMTP code. `535` means
a wrong username or App Password. A timeout means outbound port 587 is blocked on your network.

Clean up afterwards: `docker volume rm jobpilot_rehearsal_data jobpilot_rehearsal_cvs`.

## 4. Go live

Follow **docs/operations/deploy-without-domain.md** on the server. In short:

```bash
./deploy/init.sh   # sslip.io hostname, secrets, the Gmail details you just tested
docker compose -f deploy/compose.production.yml --env-file deploy/.env.production up -d --build
docker compose -f deploy/compose.production.yml --env-file deploy/.env.production logs -f caddy   # certificate
```

Use a **new** encryption key in production (init.sh generates one), not the rehearsal key. Then confirm what
could not be checked locally:

- [ ] `https://<ip-with-dashes>.sslip.io` loads with a valid padlock (Caddy log: "certificate obtained")
- [ ] Sign-up email links point at the https address
- [ ] One form-fill rehearsal completes, which proves Chromium works inside the worker container
- [ ] Make yourself admin (command printed by init.sh), and back up `deploy/.env.production`

# Privacy policy, terms, and your obligations as operator

JobPilot serves **/privacy** and **/terms**, linked in the footer of every page and on the sign-up and sign-in pages. The text is in `packages/legal/content/privacy.md` and `terms.md` (plain Markdown, so a lawyer can edit it directly). Two parts follow the server's configuration so the documents can't drift from what it really does:

- **"Who receives your data"** is built from the settings in use: AI provider, email, Google sign-in, Paystack, web search, error reports, backups.
- **Sensitive-answer filling and automatic submission** are described as on or off according to `JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS` and `JOBPILOT_AUTOPILOT_SUBMIT`.

> **Not legal advice.** The text is written for the Nigeria Data Protection Act 2023 (NDPA) and the GDPR, and is accurate to the code, but your situation (company type, where your users are, what you charge) may need changes. Have a Nigerian data-protection lawyer review both before launch.

## Before launch: fill in who you are

In `deploy/.env.production` (see `.env.example`):

| Setting | Required | Example |
|---|---|---|
| `JOBPILOT_OPERATOR_NAME` | yes | `Ada Labs Ltd` or your full name if you operate as an individual |
| `JOBPILOT_PRIVACY_EMAIL` | yes | `privacy@yourdomain.com`, a mailbox someone actually reads |
| `JOBPILOT_OPERATOR_ADDRESS` | recommended | registered or postal address |
| `JOBPILOT_DPO_EMAIL` | when required (below) | `dpo@yourdomain.com` |
| `JOBPILOT_LEGAL_JURISDICTION` | optional | default `Lagos State, Nigeria` |
| `BACKUP_KEEP_MONTHLY` | keep in sync | must equal the value in `deploy/.env.backup` |

Until the first two are set, both pages show a notice, and `pnpm doctor` fails in production.

## NDPC registration and a Data Protection Officer

Under the GAID 2025, a controller processing the personal data of **more than 200 people within six months** is a data controller *of major importance*. It must register with the Nigeria Data Protection Commission, pay an annual fee by tier, and designate a Data Protection Officer. At the time of writing, the tiers were:

| People in six months | Tier | Annual fee |
|---|---|---|
| 200 to under 1,000 | Ordinary High Level | ₦10,000 |
| 1,000 to under 5,000 | Extra High Level | ₦100,000, plus an annual compliance audit return |
| over 5,000 | Ultra High Level | ₦250,000, plus an annual compliance audit return |

Check the current figures at [ndpc.gov.ng](https://ndpc.gov.ng) before you register. `pnpm admin retention` gives the number of accounts; once registered, set `JOBPILOT_DPO_EMAIL`.

## If there is a breach

The NDPA requires notifying the **NDPC within 72 hours** of becoming aware of a breach likely to put people at risk, and telling affected users without undue delay when the risk is high. The privacy policy promises this.

1. Contain it: rotate secrets (`JOBPILOT_DATA_ENCRYPTION_KEY` with `pnpm data-key:rotate`, the admin and metrics tokens, the SMTP and storage keys), and take affected parts offline if needed.
2. Record what happened, when you found out, what data and how many people were affected. The admin audit log and logs help.
3. Notify the NDPC within 72 hours, even if some details are still unknown.
4. Email affected users in plain words: what happened, what it means for them, what to do.

## When you change the documents

1. Edit the Markdown. Change `LEGAL_VERSION` and the effective date in `packages/legal/src/legal.ts` when the meaning changes (not for typo fixes).
2. Tell users before the change applies (email, or a notice in the app), as both documents promise.
3. Each account records the version it accepted at sign-up (`users.terms_version`, `terms_accepted_at`). Accounts with an older or empty version are the ones to notify. Accounts created before this feature have no version.

## Elsewhere you'll need these URLs

- **Paystack** asks for your terms, privacy policy and refund terms before going live: the terms include cancellation and refunds.
- **Chrome Web Store**: the extension listing needs the privacy policy URL (`https://<your host>/privacy`) and the data-use disclosure. That page explains what the extension reads (only the page you click on) and stores (a short-lived session token).
- **Google sign-in** (OAuth consent screen): the privacy policy and terms URLs.

# Account email

JobPilot sends three emails:

- **verification** — link to `/verify-email#token=…`
- **password reset** — link to `/reset-password#token=…`
- **account exists** — a notice when someone signs up with a registered address; at most one per address per hour

Links put the token after `#`, so it never reaches server logs or `Referer` headers.

Emails are sent after the HTTP response, so response time does not reveal whether an account exists. A failed
send is logged as `Account email failed` with the request id. The log never includes the address or the token.

## Option A: SMTP (built in; no domain needed)

JobPilot renders each email itself (subject, plain text, simple HTML) and sends it with nodemailer (MIT-0).

| Variable | Example | Notes |
|---|---|---|
| `SMTP_HOST` | `smtp.gmail.com` | Setting this selects SMTP. |
| `SMTP_PORT` | `587` | 587 uses STARTTLS; 465 uses TLS from the start. |
| `SMTP_USER` | `jobpilot.mail@gmail.com` | Required in production. |
| `SMTP_PASSWORD` | 16-character Gmail App Password | Required in production. Never your account password. |
| `EMAIL_FROM` | `JobPilot <jobpilot.mail@gmail.com>` | With Gmail, must be the same Gmail address. |

Production always requires an encrypted connection and refuses `SMTP_REQUIRE_TLS=false`.

| Provider | Free volume (2026) | Domain needed? |
|---|---|---|
| Gmail + App Password | about 500 recipients a day | No |
| Brevo SMTP relay | 300 emails a day | You verify a sender address. Mail "from" a free-mail address may fail other providers' DMARC checks, so a domain is better here. |

## Option B: webhook

Set `EMAIL_DELIVERY_URL` and `EMAIL_DELIVERY_TOKEN`. JobPilot POSTs `{ to, template, token?, expiresAt?, link? }`
with `Authorization: Bearer <token>` and an `Idempotency-Key` header. The receiving service renders and sends.
SMTP takes priority when both options are configured.

## Local development

Configure neither. Emails are skipped, and the sign-up, verify and reset pages show a "development" link instead.

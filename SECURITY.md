# Security policy

## Reporting a vulnerability

Do not open public issues containing secrets, personal data, CV files, session tokens, or exploit details that could affect a live deployment. Until a private security contact is configured for this repository, contact the repository owner through a private channel and include a minimal reproduction, affected commit, impact, and suggested mitigation.

## Current deployment warning

JobPilot is not approved for public production. The API currently uses a single-node SQLite adapter and private local filesystem storage. Production startup requires the supported `better-sqlite3` driver, an email delivery webhook, an absolute private CV directory, ClamAV, and an exact `APP_ORIGIN`; this does not by itself make a deployment production-ready. See `docs/operations/production-runbook.md`.

## Security invariants

- Never commit `.env` files, credentials, one-time tokens, session cookies, CV content, or production data.
- Keep job sources disabled until permission, attribution, terms, retention, and quotas have been reviewed and recorded.
- Do not enable stealth, CAPTCHA bypass, private ATS endpoint reverse engineering, or automated application submission without an explicitly authorized integration and verified user-consent flow.
- Run tests after changes to identity, tenancy, file handling, source collection, or application state transitions.

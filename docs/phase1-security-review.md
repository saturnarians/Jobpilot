# Phase 1 Security Review

## Implemented controls

- Passwords are hashed with a per-password random salt and Node's `scrypt`; raw passwords are never persisted.
- Email addresses are normalized and unique; login is disabled until email verification.
- Verification and password-reset tokens are high-entropy random values; only SHA-256 token hashes are stored. Tokens expire after one hour and are single-use.
- Password reset revokes every active session for that account.
- Sessions use opaque random bearer tokens; only hashes are stored. Cookies are HttpOnly, SameSite=Strict, Path=/, and Secure in production.
- Session renewal rotates the token and revokes the previous token.
- Auth endpoints use database-backed per-IP rate-limit windows. Rate-limit updates are transactionally serialized in SQLite.
- Cookie-authenticated state-changing requests require an allowed Origin; production requires `APP_ORIGIN` and rejects missing Origin on these requests.
- User, tenant, profile fact, CV metadata, and application queries include owner/tenant scope. Foreign-key constraints are enabled.
- Application idempotency keys are scoped by user + tenant and conflicting payload reuse is rejected.
- CV uploads are limited to 5 MiB, restricted to PDF/DOCX, checked against file signatures/ZIP directory entries, assigned random storage keys, stored outside the web root with restrictive permissions, and deleted through owner-scoped metadata.
- Production CV upload fails closed unless ClamAV (`clamscan`) is available and reports a clean file. Development records uploads as `UNSCANNED_DEV`.
- Production startup fails unless the supported `better-sqlite3` driver, absolute private CV storage path, `APP_ORIGIN`, and email delivery webhook settings are configured. The built-in `node:sqlite` driver is only a local test fallback.

## Required before public production launch

1. Install dependencies and rerun tests against `better-sqlite3`; the current sandbox cannot reach npm registry DNS, so this production driver has not been executed here.
2. Prefer PostgreSQL for multi-instance/serverless deployment. SQLite is single-node oriented; do not put this SQLite file on ephemeral serverless storage or share it across replicas.
3. Replace or augment local private CV disk storage with a private object store for multi-instance deployment; configure lifecycle deletion, backups, and access policies.
4. Run a real ClamAV deployment test, including scanner-unavailable and infected-file cases.
5. Validate the email webhook contract, retry behavior, domain authentication, and email delivery monitoring with a real provider.
6. Add distributed rate limiting if the API is replicated; per-file SQLite rate limits are not a substitute for shared infrastructure controls.
7. Complete external security review, CSRF/browser integration tests, account recovery UX, privacy/retention policy, backup/restore drill, and operational monitoring.

## Scope boundary

This is an engineering checklist, not a third-party penetration test or a claim of production certification. Job-site collection and application automation are not enabled by Phase 1.

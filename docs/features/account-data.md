# Data export and account deletion

**Status:** Implemented. **Code:** `packages/account/src/account-data-service.ts`; routes in `docs/api_contract.md` §7.9; `/account` page.

## Export — `GET /api/v1/account/export`

A JSON download (`jobpilot-export.json`, 3 per hour) with every row the user owns from every table that has a `user_id` column, plus:

- Saved answers decrypted for their owner (`application_answers`).
- CV files as base64 (`cv_files`).
- Excluded: credential tables (sessions, account tokens, extension codes and tokens, checkout references), any column named like a password, token, nonce, PKCE value or code hash, and form screenshots (deleted after 7 days anyway).
- External logins and cookies are not included because JobPilot never stores them.

## Deletion — `POST /api/v1/account/delete`

Body `{ "password": "...", "confirm": "DELETE MY ACCOUNT" }`, web-app session only (not the extension), 5 per hour.

1. Stops any Paystack subscription (best effort; never blocks deletion).
2. In one SQLite transaction with foreign-key checks deferred to commit: deletes child rows of the user's sessions and profiles, every row with the user's `user_id`, their rate-limit buckets, the user, and the tenant if it has no other members.
3. After commit, deletes their CV files.
4. Clears the session cookie.

`tests/billing-account.test.ts` checks that no table keeps a row for the deleted user and that another user's data is untouched.

## Not covered

- Database and file **backups** still contain deleted accounts until they age out of retention. State the retention period in the privacy policy.
- Paystack keeps its own payment records, as payment providers must.
- Table discovery uses SQLite's catalogue (ADR-0002); the deferred PostgreSQL port must replace it with `information_schema`.

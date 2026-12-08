-- Which version of the terms and privacy policy each account accepted, and when (docs/operations/legal.md).
-- Set at sign-up (email or Google). Accounts created before this migration have NULL: they have not yet been
-- shown a version, which the operator can use to ask them to review the current one.
ALTER TABLE users ADD COLUMN terms_version TEXT;
ALTER TABLE users ADD COLUMN terms_accepted_at TEXT;

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (28, CURRENT_TIMESTAMP);

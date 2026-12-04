-- (Originally numbered 013 in PR #18; renumbered to 017 when rebased onto migrations 013-016.)
-- Add bounded retry and lease-fencing metadata to the durable Instant Apply outbox.
ALTER TABLE instant_apply_outbox ADD COLUMN lease_owner TEXT;
ALTER TABLE instant_apply_outbox ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 5;
ALTER TABLE instant_apply_outbox ADD COLUMN last_error_code TEXT;
ALTER TABLE instant_apply_outbox ADD COLUMN dead_lettered_at TEXT;
CREATE INDEX IF NOT EXISTS instant_apply_outbox_claim_idx
  ON instant_apply_outbox(status, available_at, lease_until, created_at);
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (17, CURRENT_TIMESTAMP);

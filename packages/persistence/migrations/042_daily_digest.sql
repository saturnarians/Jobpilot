-- Daily email about jobs waiting for the user (docs/features/daily-digest.md). No row means on, never sent.
CREATE TABLE IF NOT EXISTS daily_digests (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_sent_at TEXT
);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (42, CURRENT_TIMESTAMP);

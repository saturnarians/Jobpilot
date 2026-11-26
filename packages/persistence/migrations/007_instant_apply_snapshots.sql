CREATE TABLE IF NOT EXISTS instant_apply_snapshots (
  session_id TEXT PRIMARY KEY REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (7, CURRENT_TIMESTAMP);

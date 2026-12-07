-- Monitoring (docs/operations/monitoring.md): each background process records that it is alive.
-- One row per service; the worker also lists when each of its loops last made progress, so a stuck loop shows
-- even while the process itself is running. No user data.
CREATE TABLE IF NOT EXISTS service_heartbeats (
  service TEXT PRIMARY KEY CHECK (service IN ('worker', 'collector', 'backup')),
  instance TEXT NOT NULL,
  started_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}' CHECK (length(details_json) <= 4000)
);

-- Retention (docs/operations/monitoring.md#retention): the days each user used JobPilot, one row per user per day.
-- Day only (no time, page, IP or device); deleted with the account (user_id) and included in their data export.
CREATE TABLE IF NOT EXISTS user_activity_days (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL CHECK (length(day) = 10),
  PRIMARY KEY (user_id, day)
);
CREATE INDEX IF NOT EXISTS user_activity_days_day_idx ON user_activity_days(day);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (27, CURRENT_TIMESTAMP);

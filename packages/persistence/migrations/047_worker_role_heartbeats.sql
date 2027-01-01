-- Worker roles (docs/operations/worker-roles.md): a worker that runs only some roles reports its own heartbeat,
-- "worker:<roles>" (for example "worker:ai" or "worker:pages+scheduler"). SQLite cannot change a CHECK in place,
-- so the table is rebuilt with the wider rule; existing heartbeats are kept.
CREATE TABLE service_heartbeats_next (
  service TEXT PRIMARY KEY CHECK (service IN ('worker', 'collector', 'backup') OR (service LIKE 'worker:%' AND length(service) <= 64)),
  instance TEXT NOT NULL,
  started_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}' CHECK (length(details_json) <= 4000)
);
INSERT INTO service_heartbeats_next (service, instance, started_at, last_seen_at, details_json)
  SELECT service, instance, started_at, last_seen_at, details_json FROM service_heartbeats;
DROP TABLE service_heartbeats;
ALTER TABLE service_heartbeats_next RENAME TO service_heartbeats;

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (47, CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS generated_materials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  material_type TEXT NOT NULL CHECK (material_type IN ('COVER_LETTER')),
  content TEXT NOT NULL,
  claims_json TEXT NOT NULL,
  warnings_json TEXT NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'NEEDS_USER_REVIEW' CHECK (review_status IN ('NEEDS_USER_REVIEW','APPROVED','REJECTED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS generated_materials_owner_idx ON generated_materials(user_id, tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS jobs_freshness_idx ON jobs(source_id, active, last_seen_at);
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (3, CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS application_events (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('APPLICATION_PREPARED','MATERIALS_REVIEWED','USER_REPORTED_SUBMITTED','USER_REPORTED_NOT_SUBMITTED','SUBMISSION_UNKNOWN','CANCELLED')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS application_events_owner_idx ON application_events(user_id, tenant_id, created_at DESC);

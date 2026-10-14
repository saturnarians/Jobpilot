CREATE TABLE IF NOT EXISTS job_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  feed_url TEXT NOT NULL,
  permission_basis TEXT NOT NULL,
  terms_url TEXT,
  terms_reviewed_at TEXT,
  attribution TEXT NOT NULL,
  allowed_hosts_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  max_requests_per_run INTEGER NOT NULL DEFAULT 1 CHECK (max_requests_per_run BETWEEN 1 AND 100),
  min_interval_seconds INTEGER NOT NULL DEFAULT 300 CHECK (min_interval_seconds >= 0),
  retention_days INTEGER NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 3650),
  max_response_bytes INTEGER NOT NULL DEFAULT 2000000 CHECK (max_response_bytes > 0),
  max_records_per_response INTEGER NOT NULL DEFAULT 500 CHECK (max_records_per_response > 0),
  requests_used INTEGER NOT NULL DEFAULT 0 CHECK (requests_used >= 0),
  last_fetched_at TEXT,
  next_allowed_at TEXT,
  etag TEXT,
  last_modified TEXT,
  last_status TEXT NOT NULL DEFAULT 'NEVER_RUN',
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES job_sources(id) ON DELETE RESTRICT,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  company TEXT NOT NULL,
  location TEXT,
  work_mode TEXT CHECK (work_mode IS NULL OR work_mode IN ('REMOTE', 'HYBRID', 'ONSITE', 'UNKNOWN')),
  description TEXT,
  apply_url TEXT NOT NULL,
  source_url TEXT NOT NULL,
  posted_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  UNIQUE(source_id, external_id)
);
CREATE INDEX IF NOT EXISTS jobs_active_recent_idx ON jobs(active, posted_at DESC, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS jobs_source_idx ON jobs(source_id, external_id);
CREATE TABLE IF NOT EXISTS job_source_runs (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES job_sources(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('SUCCESS', 'NOT_MODIFIED', 'BLOCKED', 'RATE_LIMITED', 'FAILED', 'DISABLED', 'QUOTA_EXCEEDED')),
  http_status INTEGER,
  records_seen INTEGER NOT NULL DEFAULT 0,
  records_inserted INTEGER NOT NULL DEFAULT 0,
  records_updated INTEGER NOT NULL DEFAULT 0,
  records_rejected INTEGER NOT NULL DEFAULT 0,
  error_code TEXT
);
CREATE INDEX IF NOT EXISTS job_source_runs_recent_idx ON job_source_runs(source_id, started_at DESC);
CREATE TABLE IF NOT EXISTS saved_jobs (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'SAVED' CHECK (status IN ('SAVED', 'APPLIED', 'DISMISSED')),
  notes TEXT,
  saved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(user_id, tenant_id, job_id)
);
CREATE INDEX IF NOT EXISTS saved_jobs_owner_idx ON saved_jobs(user_id, tenant_id, status, updated_at DESC);
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (2, CURRENT_TIMESTAMP);

-- Automatic scoring, saved searches and the application queue (docs/features/recommendations.md).

-- What a user wants found. Each active search is scored on a schedule; matches at or above min_score are queued.
CREATE TABLE IF NOT EXISTS saved_searches (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  query TEXT NOT NULL DEFAULT '' CHECK (length(query) <= 100),
  location TEXT NOT NULL DEFAULT '' CHECK (length(location) <= 100),
  work_mode TEXT NOT NULL DEFAULT '' CHECK (work_mode IN ('', 'REMOTE', 'HYBRID', 'ONSITE')),
  min_score INTEGER NOT NULL DEFAULT 7 CHECK (min_score BETWEEN 1 AND 10),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  last_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS saved_searches_owner_idx ON saved_searches(user_id, tenant_id, active);

-- One score per user and job. Reused until the profile or the job changes (the two hashes).
CREATE TABLE IF NOT EXISTS job_scores (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  score INTEGER NOT NULL CHECK (score BETWEEN 1 AND 10),
  rules_score INTEGER NOT NULL CHECK (rules_score BETWEEN 0 AND 100),
  method TEXT NOT NULL CHECK (method IN ('AI', 'RULES')),
  model TEXT,
  reasons_json TEXT NOT NULL DEFAULT '[]',
  missing_json TEXT NOT NULL DEFAULT '[]',
  profile_hash TEXT NOT NULL,
  job_hash TEXT NOT NULL,
  scored_at TEXT NOT NULL,
  PRIMARY KEY (user_id, tenant_id, job_id)
);
CREATE INDEX IF NOT EXISTS job_scores_rank_idx ON job_scores(user_id, tenant_id, score DESC, scored_at DESC);
CREATE INDEX IF NOT EXISTS job_scores_ai_day_idx ON job_scores(user_id, tenant_id, method, scored_at);

-- Jobs waiting for the user: QUEUED (matched) → PREPARING → READY (materials drafted, form filled) → APPROVED,
-- or DISMISSED / FAILED. One row per user and job, so a job is never queued twice.
CREATE TABLE IF NOT EXISTS application_queue (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  saved_search_id TEXT REFERENCES saved_searches(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'PREPARING', 'READY', 'APPROVED', 'DISMISSED', 'FAILED')),
  score INTEGER NOT NULL CHECK (score BETWEEN 1 AND 10),
  session_id TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, tenant_id, job_id)
);
CREATE INDEX IF NOT EXISTS application_queue_owner_idx ON application_queue(user_id, tenant_id, status, score DESC);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (20, CURRENT_TIMESTAMP);

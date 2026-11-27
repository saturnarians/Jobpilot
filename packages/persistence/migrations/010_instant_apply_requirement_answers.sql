-- The user's own answer per extracted requirement. requirement_text pins the answer to the exact line it was given for.
CREATE TABLE IF NOT EXISTS instant_apply_requirement_answers (
  session_id TEXT NOT NULL REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  requirement_index INTEGER NOT NULL CHECK (requirement_index >= 0),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  requirement_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('HAVE','GAP')),
  fact_id TEXT REFERENCES profile_facts(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, requirement_index)
);
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (10, CURRENT_TIMESTAMP);

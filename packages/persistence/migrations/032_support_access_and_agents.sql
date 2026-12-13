-- Support access (docs/operations/support-access.md): an admin opens one user's account, with a reason, for 30 minutes.
-- The actor and session columns have no foreign key on purpose: the user's history survives the admin signing out or leaving.
CREATE TABLE IF NOT EXISTS support_access (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  target_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 500),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS support_access_target_idx ON support_access(target_user_id, created_at);

-- Agents (docs/features/agents.md): anything that acts for a user without a click. An agent acts as one user per run
-- (agent_id + user_id) and only when the server, the admins and the user all allow it.
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
);
INSERT OR IGNORE INTO agents(id) VALUES ('scorer'), ('coach'), ('preparer'), ('filler');

-- No row means on and allowed, as before this migration.
CREATE TABLE IF NOT EXISTS agent_settings (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_enabled INTEGER NOT NULL DEFAULT 1 CHECK (user_enabled IN (0, 1)),
  admin_allowed INTEGER NOT NULL DEFAULT 1 CHECK (admin_allowed IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, user_id)
);

-- What each agent did for each user; kept 30 days.
CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_runs_user_idx ON agent_runs(user_id, agent_id, created_at);
CREATE INDEX IF NOT EXISTS agent_runs_created_idx ON agent_runs(created_at);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (32, CURRENT_TIMESTAMP);

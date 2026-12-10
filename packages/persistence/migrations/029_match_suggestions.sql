-- Match coach suggestions (docs/features/match-coach.md): a weekly check offers a user with no matches one change
-- to their saved search. Nothing changes until the user presses Apply.
CREATE TABLE IF NOT EXISTS match_suggestions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  saved_search_id TEXT REFERENCES saved_searches(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('LOWER_MINIMUM', 'DROP_LOCATION', 'DROP_WORK_MODE')),
  -- The change, as the search fields it sets (e.g. {"minScore":6}), and what it would have found.
  change_json TEXT NOT NULL,
  expected_matches INTEGER NOT NULL CHECK (expected_matches >= 0),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACCEPTED', 'DISMISSED', 'EXPIRED')),
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS match_suggestions_owner_idx ON match_suggestions(user_id, tenant_id, status, created_at);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (29, CURRENT_TIMESTAMP);

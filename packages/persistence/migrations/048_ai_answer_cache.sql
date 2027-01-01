-- Remembered AI answers (docs/features/ai-answer-cache.md). The key is a hash of the scope, model and whole request;
-- the question itself is not stored. user_id is set only for per-user answers (job fit), so they are exported and
-- deleted with the account; shared answers (is this page a job, which fact names fit these form labels) have none.
CREATE TABLE IF NOT EXISTS ai_answer_cache (
  cache_key TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  model TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  answer TEXT NOT NULL CHECK (length(answer) <= 20000),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ai_answer_cache_expiry ON ai_answer_cache (expires_at);
CREATE INDEX IF NOT EXISTS ai_answer_cache_user ON ai_answer_cache (user_id) WHERE user_id IS NOT NULL;

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (48, CURRENT_TIMESTAMP);

-- Shared AI call budget (docs/operations/ai-budget.md). One row per UTC day and scope:
--   'all'          every call today, checked against JOBPILOT_LLM_DAILY_CALL_LIMIT
--   'user:<id>'    one user's calls today, checked against JOBPILOT_LLM_DAILY_CALLS_PER_USER
--   'purpose:<P>'  calls today for one purpose (SCORING, DRAFTING, …), for the status page only
-- Every process (API, worker) counts here, so the limit holds across processes and restarts.
-- Rows older than 35 days are deleted by the budget itself.
CREATE TABLE IF NOT EXISTS ai_call_usage (
  day TEXT NOT NULL,
  scope TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0 CHECK (calls >= 0),
  PRIMARY KEY (day, scope)
);
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (31, CURRENT_TIMESTAMP);

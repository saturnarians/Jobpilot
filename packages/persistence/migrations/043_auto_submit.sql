-- Hands-off pipeline, last step (docs/features/pipeline.md): per-search opt-in to submit filled forms automatically.
-- Needs auto_fill on; consent is recorded like the other steps, and turning it off clears it.
ALTER TABLE saved_searches ADD COLUMN auto_submit INTEGER NOT NULL DEFAULT 0 CHECK (auto_submit IN (0, 1));
ALTER TABLE saved_searches ADD COLUMN auto_submit_consented_at TEXT;

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (43, CURRENT_TIMESTAMP);

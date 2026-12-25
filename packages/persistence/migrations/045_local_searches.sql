-- Saved searches for local jobs only (docs/features/location-matching.md): every work arrangement except remote.
-- Its own column because the CHECK on work_mode (migration 020) cannot be widened without rebuilding the table.
ALTER TABLE saved_searches ADD COLUMN local_only INTEGER NOT NULL DEFAULT 0 CHECK (local_only IN (0, 1));

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (45, CURRENT_TIMESTAMP);

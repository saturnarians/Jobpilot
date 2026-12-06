-- Hands-off pipeline (docs/features/pipeline.md): per-search opt-in to prepare and fill matches automatically.
-- Consent is recorded with the policy version and time it was given; turning a step off clears it.
ALTER TABLE saved_searches ADD COLUMN auto_prepare INTEGER NOT NULL DEFAULT 0 CHECK (auto_prepare IN (0, 1));
ALTER TABLE saved_searches ADD COLUMN auto_prepare_consented_at TEXT;
ALTER TABLE saved_searches ADD COLUMN auto_fill INTEGER NOT NULL DEFAULT 0 CHECK (auto_fill IN (0, 1));
ALTER TABLE saved_searches ADD COLUMN auto_fill_consented_at TEXT;
ALTER TABLE saved_searches ADD COLUMN auto_consent_version TEXT;
-- The candidate profile auto-fill uses; the profile's facts are what gets typed into forms.
ALTER TABLE saved_searches ADD COLUMN candidate_profile_id TEXT REFERENCES candidate_profiles(id) ON DELETE SET NULL;

-- When each step happened (daily caps count these), and how the form fill went.
ALTER TABLE application_queue ADD COLUMN prepared_at TEXT;
ALTER TABLE application_queue ADD COLUMN prepared_by TEXT CHECK (prepared_by IN ('USER', 'PIPELINE'));
ALTER TABLE application_queue ADD COLUMN fill_state TEXT CHECK (fill_state IN ('REQUESTED', 'UNSUPPORTED', 'NO_PROFILE', 'PLAN_LIMIT', 'ERROR'));
ALTER TABLE application_queue ADD COLUMN fill_requested_at TEXT;
ALTER TABLE application_queue ADD COLUMN prefill_id TEXT;
CREATE INDEX IF NOT EXISTS application_queue_prepared_idx ON application_queue(user_id, tenant_id, prepared_at);
CREATE INDEX IF NOT EXISTS application_queue_fill_idx ON application_queue(user_id, tenant_id, fill_requested_at);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (21, CURRENT_TIMESTAMP);

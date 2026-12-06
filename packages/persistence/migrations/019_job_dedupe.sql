-- Same opening listed by two sources (an aggregator and the employer's own board): the listing shows one.
-- dedupe_key = normalised "company|title" (set by the collector); dedupe_rank 0 = employer board, 1 = aggregator.
-- See docs/features/job-sources.md#duplicates.
ALTER TABLE jobs ADD COLUMN dedupe_key TEXT;
ALTER TABLE jobs ADD COLUMN dedupe_rank INTEGER NOT NULL DEFAULT 1;
CREATE INDEX IF NOT EXISTS jobs_dedupe_key_idx ON jobs(dedupe_key);

-- Rough key for jobs collected before this migration; the collector replaces it with the exact key on its next pass.
UPDATE jobs SET dedupe_key = lower(trim(company)) || '|' || lower(trim(title)) WHERE dedupe_key IS NULL;
UPDATE jobs SET dedupe_rank = 0
  WHERE source_id LIKE 'greenhouse-%' OR source_id LIKE 'lever-%' OR source_id LIKE 'ashby-%';

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (19, CURRENT_TIMESTAMP);

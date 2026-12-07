-- Pay ranges on jobs (docs/features/job-sources.md#pay). The columns are added idempotently by both writers —
-- SqliteStore.ensureColumn (API) and JobStore (collector) — because either may upgrade first; this file records
-- the version. pay_source: STRUCTURED (the source's own fields) or TEXT (read from the description).
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (24, CURRENT_TIMESTAMP);

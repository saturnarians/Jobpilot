# Job Preparation Database Plan (M1)

## Migration 012

Migration `012_candidate_profiles_and_generation.sql` adds:
- `candidate_profiles`: user/tenant-owned profile metadata and version counter.
- `candidate_profile_facts`: selected shared facts, order and optional unverified presentation override.
- `candidate_profile_cv_documents`: selected private CV metadata and primary/order flags.
- `candidate_profile_versions`: immutable JSON snapshot for every profile version.
- `candidate_profile_session_snapshots`: immutable selected-profile snapshot pinned to an Instant Apply session.
- `instant_apply_sessions.candidate_profile_id` and `candidate_profile_version`: selected profile pointer.
- `generation_preferences`: disabled-by-default user/tenant opt-in and bounded per-job material count.
- `generation_consents`: per-session profile-bound allowlist, expiry, budget and revocation.
- provenance columns on `generated_materials`: profile/version, generation consent, material version, source fact IDs and optional CV document ID.

## Data preservation

- Existing `profile_facts` and `cv_documents` remain canonical and are not copied or deleted.
- No profile is silently created or selected for existing sessions.
- Existing preparation sessions have no profile snapshot and therefore cannot use the new match/generation workflow until a candidate explicitly selects a profile.
- Existing generated materials remain readable; new provenance columns are nullable for historical records.
- SQLite migration 012 is guarded by `schema_migrations` because it includes `ALTER TABLE` statements.

## Integrity

Composite owner/tenant foreign keys are used for fact and CV associations. The profile version snapshot is written in the same transaction as profile creation/update. A session snapshot references the profile version and stores the full immutable JSON payload, including fact values and CV metadata. Generation consent references the selected profile/version and is revoked when selection changes or the global preference is disabled.

## PostgreSQL migration

SQLite is the production database for the initial single-instance deployment (ADR-0002), so migration 012 is the production migration. A PostgreSQL port is deferred future-scale work. If it is ever needed, before cutover port all constraints and transactions, verify foreign-key behavior, test tenant isolation, compare row counts/checksums, and perform a rollback-capable migration rehearsal. Do not claim PostgreSQL support based on this migration.

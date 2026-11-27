-- Rebuild to widen the material_type CHECK for IA-3c. Applied once by SqliteStore (guarded on schema_migrations version 11).
CREATE TABLE generated_materials_v11 (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
  instant_apply_session_id TEXT REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  material_type TEXT NOT NULL CHECK (material_type IN ('COVER_LETTER','TAILORED_CV','SCREENING_ANSWERS')),
  content TEXT NOT NULL,
  claims_json TEXT NOT NULL,
  warnings_json TEXT NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'NEEDS_USER_REVIEW' CHECK (review_status IN ('NEEDS_USER_REVIEW','APPROVED','REJECTED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((job_id IS NULL) <> (instant_apply_session_id IS NULL))
);
INSERT INTO generated_materials_v11 SELECT id,user_id,tenant_id,job_id,instant_apply_session_id,material_type,content,claims_json,warnings_json,review_status,created_at,updated_at FROM generated_materials;
DROP TABLE generated_materials;
ALTER TABLE generated_materials_v11 RENAME TO generated_materials;
CREATE INDEX IF NOT EXISTS generated_materials_owner_idx ON generated_materials(user_id, tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS generated_materials_session_idx ON generated_materials(instant_apply_session_id);
INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (11, CURRENT_TIMESTAMP);

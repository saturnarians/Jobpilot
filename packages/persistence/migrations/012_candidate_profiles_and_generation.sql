-- Candidate profiles select from a shared fact library. A preparation session pins an immutable profile snapshot.
CREATE UNIQUE INDEX IF NOT EXISTS profile_facts_scope_unique ON profile_facts(id,user_id,tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS cv_documents_scope_unique ON cv_documents(id,user_id,tenant_id);

CREATE TABLE IF NOT EXISTS candidate_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  summary TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(id,user_id,tenant_id),
  UNIQUE(user_id,tenant_id,name)
);
CREATE INDEX IF NOT EXISTS candidate_profiles_owner_idx ON candidate_profiles(user_id,tenant_id,updated_at DESC);

CREATE TABLE IF NOT EXISTS candidate_profile_facts (
  profile_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  presentation_override TEXT,
  presentation_verified INTEGER NOT NULL DEFAULT 0 CHECK (presentation_verified IN (0,1)),
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY(profile_id,fact_id),
  FOREIGN KEY(profile_id,user_id,tenant_id) REFERENCES candidate_profiles(id,user_id,tenant_id) ON DELETE CASCADE,
  FOREIGN KEY(fact_id,user_id,tenant_id) REFERENCES profile_facts(id,user_id,tenant_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS candidate_profile_facts_owner_idx ON candidate_profile_facts(user_id,tenant_id,profile_id,position);

CREATE TABLE IF NOT EXISTS candidate_profile_cv_documents (
  profile_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  created_at TEXT NOT NULL,
  PRIMARY KEY(profile_id,document_id),
  FOREIGN KEY(profile_id,user_id,tenant_id) REFERENCES candidate_profiles(id,user_id,tenant_id) ON DELETE CASCADE,
  FOREIGN KEY(document_id,user_id,tenant_id) REFERENCES cv_documents(id,user_id,tenant_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS candidate_profile_cvs_owner_idx ON candidate_profile_cv_documents(user_id,tenant_id,profile_id,position);

CREATE TABLE IF NOT EXISTS candidate_profile_versions (
  profile_id TEXT NOT NULL REFERENCES candidate_profiles(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  snapshot_json TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY(profile_id,version)
);

CREATE TABLE IF NOT EXISTS candidate_profile_session_snapshots (
  session_id TEXT PRIMARY KEY REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL,
  profile_version INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(profile_id,user_id,tenant_id) REFERENCES candidate_profiles(id,user_id,tenant_id),
  FOREIGN KEY(profile_id,profile_version) REFERENCES candidate_profile_versions(profile_id,version)
);
CREATE INDEX IF NOT EXISTS candidate_profile_session_owner_idx ON candidate_profile_session_snapshots(user_id,tenant_id,profile_id);

ALTER TABLE instant_apply_sessions ADD COLUMN candidate_profile_id TEXT REFERENCES candidate_profiles(id);
ALTER TABLE instant_apply_sessions ADD COLUMN candidate_profile_version INTEGER;

CREATE TABLE IF NOT EXISTS generation_preferences (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  max_materials_per_job INTEGER NOT NULL DEFAULT 3 CHECK (max_materials_per_job BETWEEN 1 AND 5),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(user_id,tenant_id)
);

CREATE TABLE IF NOT EXISTS generation_consents (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL,
  profile_version INTEGER NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  material_types_json TEXT NOT NULL,
  max_materials INTEGER NOT NULL CHECK (max_materials BETWEEN 1 AND 5),
  policy_version TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY(profile_id,user_id,tenant_id) REFERENCES candidate_profiles(id,user_id,tenant_id)
);
CREATE INDEX IF NOT EXISTS generation_consents_session_idx ON generation_consents(session_id,user_id,tenant_id,expires_at);

ALTER TABLE generated_materials ADD COLUMN profile_id TEXT REFERENCES candidate_profiles(id);
ALTER TABLE generated_materials ADD COLUMN profile_version INTEGER;
ALTER TABLE generated_materials ADD COLUMN generation_consent_id TEXT REFERENCES generation_consents(id);
ALTER TABLE generated_materials ADD COLUMN material_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE generated_materials ADD COLUMN source_fact_ids_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE generated_materials ADD COLUMN source_cv_document_id TEXT REFERENCES cv_documents(id);

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (12,CURRENT_TIMESTAMP);

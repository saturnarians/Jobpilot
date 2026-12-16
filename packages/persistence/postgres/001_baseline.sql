-- JobPilot PostgreSQL baseline schema, ported from SQLite migrations 001-012.
-- SQLite-only generated_materials table rebuilds (009/011) are represented by their final shape.
-- Fresh-database baseline only. Future changes must be additive migrations 013+.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL,
  password_hash TEXT NOT NULL, tenant_id TEXT NOT NULL REFERENCES tenants(id),
  created_at TEXT NOT NULL, email_verified_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS account_tokens (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL CHECK (purpose IN ('EMAIL_VERIFY','PASSWORD_RESET')),
  expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS account_tokens_user_purpose_idx ON account_tokens(user_id, purpose);
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY, window_started_at INTEGER NOT NULL, request_count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS profile_facts (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  fact_key TEXT NOT NULL, fact_value TEXT NOT NULL, source TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(user_id, fact_key)
);
CREATE TABLE IF NOT EXISTS cv_documents (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  original_name TEXT NOT NULL, storage_key TEXT NOT NULL UNIQUE, mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0), sha256 TEXT NOT NULL,
  scan_status TEXT NOT NULL DEFAULT 'PENDING', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cv_documents_owner_idx ON cv_documents(user_id, tenant_id);
-- PDF copy of a Word CV (SQLite migration 040; docs/features/cv-files.md).
ALTER TABLE cv_documents ADD COLUMN IF NOT EXISTS pdf_storage_key TEXT;
ALTER TABLE cv_documents ADD COLUMN IF NOT EXISTS pdf_size_bytes INTEGER;
ALTER TABLE cv_documents ADD COLUMN IF NOT EXISTS pdf_sha256 TEXT;
CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_title TEXT NOT NULL, company_name TEXT NOT NULL, status TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS applications_owner_idx ON applications(user_id, tenant_id, created_at DESC);
CREATE TABLE IF NOT EXISTS application_idempotency (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL, payload_hash TEXT NOT NULL,
  application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL, PRIMARY KEY(user_id, tenant_id, idempotency_key)
);



CREATE TABLE IF NOT EXISTS job_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  feed_url TEXT NOT NULL,
  permission_basis TEXT NOT NULL,
  terms_url TEXT,
  terms_reviewed_at TEXT,
  attribution TEXT NOT NULL,
  allowed_hosts_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  max_requests_per_run INTEGER NOT NULL DEFAULT 1 CHECK (max_requests_per_run BETWEEN 1 AND 100),
  min_interval_seconds INTEGER NOT NULL DEFAULT 300 CHECK (min_interval_seconds >= 0),
  retention_days INTEGER NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 3650),
  max_response_bytes INTEGER NOT NULL DEFAULT 2000000 CHECK (max_response_bytes > 0),
  max_records_per_response INTEGER NOT NULL DEFAULT 500 CHECK (max_records_per_response > 0),
  requests_used INTEGER NOT NULL DEFAULT 0 CHECK (requests_used >= 0),
  last_fetched_at TEXT,
  next_allowed_at TEXT,
  etag TEXT,
  last_modified TEXT,
  last_status TEXT NOT NULL DEFAULT 'NEVER_RUN',
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES job_sources(id) ON DELETE RESTRICT,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  company TEXT NOT NULL,
  location TEXT,
  work_mode TEXT CHECK (work_mode IS NULL OR work_mode IN ('REMOTE', 'HYBRID', 'ONSITE', 'UNKNOWN')),
  description TEXT,
  apply_url TEXT NOT NULL,
  source_url TEXT NOT NULL,
  posted_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  UNIQUE(source_id, external_id)
);
CREATE INDEX IF NOT EXISTS jobs_active_recent_idx ON jobs(active, posted_at DESC, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS jobs_source_idx ON jobs(source_id, external_id);
CREATE TABLE IF NOT EXISTS job_source_runs (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES job_sources(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('SUCCESS', 'NOT_MODIFIED', 'BLOCKED', 'RATE_LIMITED', 'FAILED', 'DISABLED', 'QUOTA_EXCEEDED')),
  http_status INTEGER,
  records_seen INTEGER NOT NULL DEFAULT 0,
  records_inserted INTEGER NOT NULL DEFAULT 0,
  records_updated INTEGER NOT NULL DEFAULT 0,
  records_rejected INTEGER NOT NULL DEFAULT 0,
  error_code TEXT
);
CREATE INDEX IF NOT EXISTS job_source_runs_recent_idx ON job_source_runs(source_id, started_at DESC);
CREATE TABLE IF NOT EXISTS saved_jobs (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'SAVED' CHECK (status IN ('SAVED', 'APPLIED', 'DISMISSED')),
  notes TEXT,
  saved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(user_id, tenant_id, job_id)
);
CREATE INDEX IF NOT EXISTS saved_jobs_owner_idx ON saved_jobs(user_id, tenant_id, status, updated_at DESC);



CREATE INDEX IF NOT EXISTS jobs_freshness_idx ON jobs(source_id, active, last_seen_at);

CREATE TABLE IF NOT EXISTS application_events (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('APPLICATION_PREPARED','MATERIALS_REVIEWED','USER_REPORTED_SUBMITTED','USER_REPORTED_NOT_SUBMITTED','SUBMISSION_UNKNOWN','CANCELLED')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS application_events_owner_idx ON application_events(user_id, tenant_id, created_at DESC);


CREATE TABLE IF NOT EXISTS execution_preferences (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  mode TEXT NOT NULL CHECK (mode IN ('MANUAL','APPROVAL_REQUIRED','AUTONOMOUS')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, tenant_id)
);
CREATE INDEX IF NOT EXISTS execution_preferences_tenant_idx ON execution_preferences(tenant_id, user_id);

CREATE TABLE IF NOT EXISTS execution_consents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('DRAFT','AUTOFILL','SUBMIT')),
  target TEXT,
  policy_version TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS execution_consents_owner_idx ON execution_consents(user_id, tenant_id, scope, expires_at);



CREATE TABLE IF NOT EXISTS instant_apply_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source_url TEXT NOT NULL,
  source_host TEXT NOT NULL,
  consent_policy_version TEXT NOT NULL,
  process_consent_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING','PROCESSING','EXTRACTED','FAILED','CANCELLED')),
  job_json TEXT,
  content_hash TEXT,
  extraction_method TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS instant_apply_sessions_owner_idx
  ON instant_apply_sessions(user_id, tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS instant_apply_sessions_status_idx
  ON instant_apply_sessions(status, updated_at);

CREATE TABLE IF NOT EXISTS instant_apply_idempotency (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY(user_id, tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS instant_apply_outbox (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('PENDING','PROCESSING','COMPLETED','FAILED','CANCELLED')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5,
  available_at TEXT NOT NULL,
  lease_owner TEXT,
  lease_until TEXT,
  last_error_code TEXT,
  dead_lettered_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS instant_apply_outbox_ready_idx
  ON instant_apply_outbox(status, available_at, lease_until);
CREATE INDEX IF NOT EXISTS instant_apply_outbox_claim_idx
  ON instant_apply_outbox(status, available_at, lease_until, created_at);



CREATE TABLE IF NOT EXISTS extension_authorization_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  extension_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  nonce TEXT NOT NULL,
  pkce_challenge TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS extension_authorization_codes_expiry_idx
  ON extension_authorization_codes(expires_at);

CREATE TABLE IF NOT EXISTS extension_access_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  extension_id TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS extension_access_tokens_owner_idx
  ON extension_access_tokens(user_id, tenant_id, expires_at);



CREATE TABLE IF NOT EXISTS instant_apply_snapshots (
  session_id TEXT PRIMARY KEY REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);



CREATE TABLE IF NOT EXISTS application_outcomes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  application_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('GMAIL', 'OUTLOOK', 'MANUAL')),
  provider_message_id TEXT,
  classifier_version TEXT NOT NULL,
  outcome_type TEXT NOT NULL CHECK (outcome_type IN (
    'INTERVIEW_INVITATION', 'RECRUITER_SCREEN', 'ASSESSMENT', 'REJECTION',
    'OFFER', 'WITHDRAWAL', 'AMBIGUOUS'
  )),
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  status TEXT NOT NULL CHECK (status IN ('RECORDED', 'SUGGESTED', 'CORRECTED', 'DISMISSED', 'DELETED')),
  evidence_received_at TEXT,
  detected_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (application_id) REFERENCES applications(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE,
  UNIQUE (tenant_id, user_id, provider, provider_message_id, classifier_version)
);

CREATE INDEX IF NOT EXISTS idx_application_outcomes_owner_created
  ON application_outcomes(tenant_id, user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_application_outcomes_application
  ON application_outcomes(tenant_id, user_id, application_id, detected_at DESC);

CREATE TABLE IF NOT EXISTS application_outcome_audit (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  outcome_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('AUTO_RECORDED', 'SUGGESTED', 'CORRECTED', 'RELINKED', 'DISMISSED', 'DELETED')),
  previous_value TEXT,
  next_value TEXT,
  reason TEXT,
  occurred_at TEXT NOT NULL,
  FOREIGN KEY (outcome_id) REFERENCES application_outcomes(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_outcome_audit_owner_time
  ON application_outcome_audit(tenant_id, user_id, occurred_at DESC);


CREATE TABLE generated_materials (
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
CREATE INDEX IF NOT EXISTS generated_materials_owner_idx ON generated_materials(user_id, tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS generated_materials_session_idx ON generated_materials(instant_apply_session_id);


-- The user's own answer per extracted requirement. requirement_text pins the answer to the exact line it was given for.
CREATE TABLE IF NOT EXISTS instant_apply_requirement_answers (
  session_id TEXT NOT NULL REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  requirement_index INTEGER NOT NULL CHECK (requirement_index >= 0),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  requirement_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('HAVE','GAP')),
  fact_id TEXT REFERENCES profile_facts(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, requirement_index)
);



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

ALTER TABLE instant_apply_sessions ADD COLUMN IF NOT EXISTS candidate_profile_id TEXT REFERENCES candidate_profiles(id);
ALTER TABLE instant_apply_sessions ADD COLUMN IF NOT EXISTS candidate_profile_version INTEGER;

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

ALTER TABLE generated_materials ADD COLUMN IF NOT EXISTS profile_id TEXT REFERENCES candidate_profiles(id);
ALTER TABLE generated_materials ADD COLUMN IF NOT EXISTS profile_version INTEGER;
ALTER TABLE generated_materials ADD COLUMN IF NOT EXISTS generation_consent_id TEXT REFERENCES generation_consents(id);
ALTER TABLE generated_materials ADD COLUMN IF NOT EXISTS material_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE generated_materials ADD COLUMN IF NOT EXISTS source_fact_ids_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE generated_materials ADD COLUMN IF NOT EXISTS source_cv_document_id TEXT REFERENCES cv_documents(id);



CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique ON users (LOWER(email));

INSERT INTO schema_migrations(version, applied_at) VALUES (12, CURRENT_TIMESTAMP) ON CONFLICT (version) DO NOTHING;

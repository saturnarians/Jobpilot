-- JobPilot's PostgreSQL schema (docs/operations/postgres.md), equal to the SQLite schema after migration 049.
-- Generated from the SQLite schema, then these PostgreSQL-only parts added by hand at the end:
--   * extensions: pgvector (meaning search) and pg_trgm (fast substring search);
--   * job search: trigram indexes instead of SQLite's FTS5 table and its triggers;
--   * users.email: unique ignoring case (SQLite's COLLATE NOCASE);
--   * every foreign key DEFERRABLE, so account deletion can check references at commit.
-- Types: INTEGER → BIGINT (some hold millisecond timestamps), REAL → DOUBLE PRECISION, BLOB → BYTEA. Timestamps stay
-- ISO-8601 TEXT, as in SQLite, so the same queries compare them the same way.
-- Later changes go in numbered files here (050_… matching migrations/050_…); tests/postgres-schema-parity.test.ts
-- fails when the two schemas differ.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL, tenant_id TEXT NOT NULL REFERENCES tenants(id) DEFERRABLE INITIALLY IMMEDIATE,
  created_at TEXT NOT NULL, email_verified_at TEXT
, suspended_at TEXT, terms_version TEXT, terms_accepted_at TEXT, role TEXT NOT NULL DEFAULT 'USER' CHECK (role IN ('USER','ADMIN','SUPERADMIN')));

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  expires_at TEXT NOT NULL, created_at TEXT NOT NULL
, authenticated_at TEXT);

CREATE TABLE IF NOT EXISTS account_tokens (
  token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  purpose TEXT NOT NULL CHECK (purpose IN ('EMAIL_VERIFY','PASSWORD_RESET')),
  expires_at TEXT NOT NULL, used_at TEXT, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY, window_started_at BIGINT NOT NULL, request_count BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS profile_facts (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  fact_key TEXT NOT NULL, fact_value TEXT NOT NULL, source TEXT NOT NULL,
  verified BIGINT NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(user_id, fact_key)
);

ALTER TABLE profile_facts ADD CONSTRAINT profile_facts_id_user_id_tenant_id_key UNIQUE (id,user_id,tenant_id);

CREATE TABLE IF NOT EXISTS cv_documents (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  original_name TEXT NOT NULL, storage_key TEXT NOT NULL UNIQUE, mime_type TEXT NOT NULL,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0), sha256 TEXT NOT NULL,
  scan_status TEXT NOT NULL DEFAULT 'PENDING', created_at TEXT NOT NULL
, pdf_storage_key TEXT, pdf_size_bytes BIGINT, pdf_sha256 TEXT);

ALTER TABLE cv_documents ADD CONSTRAINT cv_documents_id_user_id_tenant_id_key UNIQUE (id,user_id,tenant_id);

CREATE TABLE IF NOT EXISTS applications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  job_title TEXT NOT NULL, company_name TEXT NOT NULL, status TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS application_idempotency (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  idempotency_key TEXT NOT NULL, payload_hash TEXT NOT NULL,
  application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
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
  enabled BIGINT NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  max_requests_per_run BIGINT NOT NULL DEFAULT 1 CHECK (max_requests_per_run BETWEEN 1 AND 100),
  min_interval_seconds BIGINT NOT NULL DEFAULT 300 CHECK (min_interval_seconds >= 0),
  retention_days BIGINT NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 3650),
  max_response_bytes BIGINT NOT NULL DEFAULT 2000000 CHECK (max_response_bytes > 0),
  max_records_per_response BIGINT NOT NULL DEFAULT 500 CHECK (max_records_per_response > 0),
  requests_used BIGINT NOT NULL DEFAULT 0 CHECK (requests_used >= 0),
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
  source_id TEXT NOT NULL REFERENCES job_sources(id) ON DELETE RESTRICT DEFERRABLE INITIALLY IMMEDIATE,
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
  active BIGINT NOT NULL DEFAULT 1 CHECK (active IN (0, 1)), dedupe_key TEXT, dedupe_rank BIGINT NOT NULL DEFAULT 1, pay_min DOUBLE PRECISION, pay_max DOUBLE PRECISION, pay_currency TEXT, pay_period TEXT, pay_source TEXT,
  UNIQUE(source_id, external_id)
);

CREATE TABLE IF NOT EXISTS job_source_runs (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES job_sources(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('SUCCESS', 'NOT_MODIFIED', 'BLOCKED', 'RATE_LIMITED', 'FAILED', 'DISABLED', 'QUOTA_EXCEEDED')),
  http_status BIGINT,
  records_seen BIGINT NOT NULL DEFAULT 0,
  records_inserted BIGINT NOT NULL DEFAULT 0,
  records_updated BIGINT NOT NULL DEFAULT 0,
  records_rejected BIGINT NOT NULL DEFAULT 0,
  error_code TEXT
);

CREATE TABLE IF NOT EXISTS saved_jobs (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  status TEXT NOT NULL DEFAULT 'SAVED' CHECK (status IN ('SAVED', 'APPLIED', 'DISMISSED')),
  notes TEXT,
  saved_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(user_id, tenant_id, job_id)
);

CREATE TABLE IF NOT EXISTS application_events (
  id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  event_type TEXT NOT NULL CHECK (event_type IN ('APPLICATION_PREPARED','MATERIALS_REVIEWED','USER_REPORTED_SUBMITTED','USER_REPORTED_NOT_SUBMITTED','SUBMISSION_UNKNOWN','CANCELLED')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS execution_preferences (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  mode TEXT NOT NULL CHECK (mode IN ('MANUAL','APPROVAL_REQUIRED','AUTONOMOUS')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, tenant_id)
);

CREATE TABLE IF NOT EXISTS execution_consents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  scope TEXT NOT NULL CHECK (scope IN ('DRAFT','AUTOFILL','SUBMIT')),
  target TEXT,
  policy_version TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS candidate_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  summary TEXT,
  version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
  archived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(id,user_id,tenant_id),
  UNIQUE(user_id,tenant_id,name)
);

CREATE TABLE IF NOT EXISTS instant_apply_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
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
, candidate_profile_id TEXT REFERENCES candidate_profiles(id) DEFERRABLE INITIALLY IMMEDIATE, candidate_profile_version BIGINT);

CREATE TABLE IF NOT EXISTS instant_apply_idempotency (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE REFERENCES instant_apply_sessions(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  created_at TEXT NOT NULL,
  PRIMARY KEY(user_id, tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS instant_apply_outbox (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE REFERENCES instant_apply_sessions(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  status TEXT NOT NULL CHECK (status IN ('PENDING','PROCESSING','COMPLETED','FAILED','CANCELLED')),
  attempts BIGINT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at TEXT NOT NULL,
  lease_until TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, lease_owner TEXT, max_attempts BIGINT NOT NULL DEFAULT 5, last_error_code TEXT, dead_lettered_at TEXT, priority BIGINT NOT NULL DEFAULT 0);

CREATE TABLE IF NOT EXISTS extension_authorization_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  extension_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  nonce TEXT NOT NULL,
  pkce_challenge TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS extension_access_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  extension_id TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS instant_apply_snapshots (
  session_id TEXT PRIMARY KEY REFERENCES instant_apply_sessions(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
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
  confidence DOUBLE PRECISION NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  status TEXT NOT NULL CHECK (status IN ('RECORDED', 'SUGGESTED', 'CORRECTED', 'DISMISSED', 'DELETED')),
  evidence_received_at TEXT,
  detected_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (application_id) REFERENCES applications(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  UNIQUE (tenant_id, user_id, provider, provider_message_id, classifier_version)
);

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
  FOREIGN KEY (outcome_id) REFERENCES application_outcomes(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
);

CREATE TABLE IF NOT EXISTS instant_apply_requirement_answers (
  session_id TEXT NOT NULL REFERENCES instant_apply_sessions(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  requirement_index BIGINT NOT NULL CHECK (requirement_index >= 0),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  requirement_text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('HAVE','GAP')),
  fact_id TEXT REFERENCES profile_facts(id) ON DELETE SET NULL DEFERRABLE INITIALLY IMMEDIATE,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, requirement_index)
);

CREATE TABLE IF NOT EXISTS generation_consents (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES instant_apply_sessions(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  profile_id TEXT NOT NULL,
  profile_version BIGINT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  material_types_json TEXT NOT NULL,
  max_materials BIGINT NOT NULL CHECK (max_materials BETWEEN 1 AND 5),
  policy_version TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY(profile_id,user_id,tenant_id) REFERENCES candidate_profiles(id,user_id,tenant_id) DEFERRABLE INITIALLY IMMEDIATE
);

CREATE TABLE IF NOT EXISTS "generated_materials" (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  instant_apply_session_id TEXT REFERENCES instant_apply_sessions(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  material_type TEXT NOT NULL CHECK (material_type IN ('COVER_LETTER','TAILORED_CV','SCREENING_ANSWERS')),
  content TEXT NOT NULL,
  claims_json TEXT NOT NULL,
  warnings_json TEXT NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'NEEDS_USER_REVIEW' CHECK (review_status IN ('NEEDS_USER_REVIEW','APPROVED','REJECTED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, profile_id TEXT REFERENCES candidate_profiles(id) DEFERRABLE INITIALLY IMMEDIATE, profile_version BIGINT, generation_consent_id TEXT REFERENCES generation_consents(id) DEFERRABLE INITIALLY IMMEDIATE, material_version BIGINT NOT NULL DEFAULT 1, source_fact_ids_json TEXT NOT NULL DEFAULT '[]', source_cv_document_id TEXT REFERENCES cv_documents(id) DEFERRABLE INITIALLY IMMEDIATE,
  CHECK ((job_id IS NULL) <> (instant_apply_session_id IS NULL))
);

CREATE TABLE IF NOT EXISTS candidate_profile_facts (
  profile_id TEXT NOT NULL,
  fact_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  presentation_override TEXT,
  presentation_verified BIGINT NOT NULL DEFAULT 0 CHECK (presentation_verified IN (0,1)),
  position BIGINT NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY(profile_id,fact_id),
  FOREIGN KEY(profile_id,user_id,tenant_id) REFERENCES candidate_profiles(id,user_id,tenant_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  FOREIGN KEY(fact_id,user_id,tenant_id) REFERENCES profile_facts(id,user_id,tenant_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
);

CREATE TABLE IF NOT EXISTS candidate_profile_cv_documents (
  profile_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  position BIGINT NOT NULL DEFAULT 0,
  is_primary BIGINT NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
  created_at TEXT NOT NULL,
  PRIMARY KEY(profile_id,document_id),
  FOREIGN KEY(profile_id,user_id,tenant_id) REFERENCES candidate_profiles(id,user_id,tenant_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  FOREIGN KEY(document_id,user_id,tenant_id) REFERENCES cv_documents(id,user_id,tenant_id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE
);

CREATE TABLE IF NOT EXISTS candidate_profile_versions (
  profile_id TEXT NOT NULL REFERENCES candidate_profiles(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  version BIGINT NOT NULL CHECK (version >= 1),
  snapshot_json TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) DEFERRABLE INITIALLY IMMEDIATE,
  created_at TEXT NOT NULL,
  PRIMARY KEY(profile_id,version)
);

CREATE TABLE IF NOT EXISTS candidate_profile_session_snapshots (
  session_id TEXT PRIMARY KEY REFERENCES instant_apply_sessions(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  profile_id TEXT NOT NULL,
  profile_version BIGINT NOT NULL,
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY(profile_id,user_id,tenant_id) REFERENCES candidate_profiles(id,user_id,tenant_id) DEFERRABLE INITIALLY IMMEDIATE,
  FOREIGN KEY(profile_id,profile_version) REFERENCES candidate_profile_versions(profile_id,version) DEFERRABLE INITIALLY IMMEDIATE
);

CREATE TABLE IF NOT EXISTS generation_preferences (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  enabled BIGINT NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  max_materials_per_job BIGINT NOT NULL DEFAULT 3 CHECK (max_materials_per_job BETWEEN 1 AND 5),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(user_id,tenant_id)
);

CREATE TABLE IF NOT EXISTS application_answers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  question TEXT CHECK (question IS NULL OR length(question) BETWEEN 10 AND 300),
  category TEXT CHECK (category IS NULL OR category IN ('WORK_AUTHORIZATION','VISA_SPONSORSHIP','SALARY','NOTICE_PERIOD','RELOCATION',
    'EEO_GENDER','EEO_RACE_ETHNICITY','EEO_VETERAN','EEO_DISABILITY')),
  -- Category answers (sensitive) are stored encrypted (enc:v1:...), so the column allows the ciphertext length.
  answer TEXT NOT NULL CHECK (length(trim(answer)) BETWEEN 1 AND 4000),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((question IS NULL) <> (category IS NULL)),
  UNIQUE(user_id,tenant_id,question),
  UNIQUE(user_id,tenant_id,category)
);

CREATE TABLE IF NOT EXISTS resume_profiles (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  resume_json TEXT NOT NULL CHECK (length(resume_json) <= 200000),
  version BIGINT NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(user_id,tenant_id)
);

CREATE TABLE IF NOT EXISTS billing_accounts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  provider TEXT NOT NULL DEFAULT 'paystack' CHECK (provider = 'paystack'),
  customer_code TEXT,
  subscription_code TEXT,
  -- Paystack's per-subscription token used to cancel; not a credential for the user's account anywhere.
  subscription_email_token TEXT,
  plan TEXT NOT NULL DEFAULT 'FREE' CHECK (plan IN ('FREE','PRO')),
  status TEXT NOT NULL DEFAULT 'INACTIVE' CHECK (status IN ('INACTIVE','ACTIVE','NON_RENEWING','PAST_DUE','CANCELLED')),
  current_period_end TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(user_id,tenant_id)
);

CREATE TABLE IF NOT EXISTS billing_checkouts (
  reference TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  plan TEXT NOT NULL CHECK (plan = 'PRO'),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS billing_events (
  event_hash TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_identities (
  provider TEXT NOT NULL CHECK (provider IN ('google')),
  -- The ID token's `sub`: stable per Google account, unlike the email address.
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  email TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL,
  PRIMARY KEY (provider, subject)
);

CREATE TABLE IF NOT EXISTS oauth_login_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('google')),
  code_verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  return_to TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_audit_log (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_user_id TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS saved_searches (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  query TEXT NOT NULL DEFAULT '' CHECK (length(query) <= 100),
  location TEXT NOT NULL DEFAULT '' CHECK (length(location) <= 100),
  work_mode TEXT NOT NULL DEFAULT '' CHECK (work_mode IN ('', 'REMOTE', 'HYBRID', 'ONSITE')),
  min_score BIGINT NOT NULL DEFAULT 7 CHECK (min_score BETWEEN 1 AND 10),
  active BIGINT NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  last_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, auto_prepare BIGINT NOT NULL DEFAULT 0 CHECK (auto_prepare IN (0, 1)), auto_prepare_consented_at TEXT, auto_fill BIGINT NOT NULL DEFAULT 0 CHECK (auto_fill IN (0, 1)), auto_fill_consented_at TEXT, auto_consent_version TEXT, candidate_profile_id TEXT REFERENCES candidate_profiles(id) ON DELETE SET NULL DEFERRABLE INITIALLY IMMEDIATE, min_pay DOUBLE PRECISION CHECK (min_pay IS NULL OR min_pay > 0), pay_currency TEXT CHECK (pay_currency IS NULL OR length(pay_currency) = 3), include_unstated_pay BIGINT NOT NULL DEFAULT 1 CHECK (include_unstated_pay IN (0, 1)), exclude_json TEXT NOT NULL DEFAULT '[]', auto_submit BIGINT NOT NULL DEFAULT 0 CHECK (auto_submit IN (0, 1)), auto_submit_consented_at TEXT, local_only BIGINT NOT NULL DEFAULT 0 CHECK (local_only IN (0, 1)));

CREATE TABLE IF NOT EXISTS job_scores (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  score BIGINT NOT NULL CHECK (score BETWEEN 1 AND 10),
  rules_score BIGINT NOT NULL CHECK (rules_score BETWEEN 0 AND 100),
  method TEXT NOT NULL CHECK (method IN ('AI', 'RULES')),
  model TEXT,
  reasons_json TEXT NOT NULL DEFAULT '[]',
  missing_json TEXT NOT NULL DEFAULT '[]',
  profile_hash TEXT NOT NULL,
  job_hash TEXT NOT NULL,
  scored_at TEXT NOT NULL,
  PRIMARY KEY (user_id, tenant_id, job_id)
);

CREATE TABLE IF NOT EXISTS application_queue (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  saved_search_id TEXT REFERENCES saved_searches(id) ON DELETE SET NULL DEFERRABLE INITIALLY IMMEDIATE,
  status TEXT NOT NULL CHECK (status IN ('QUEUED', 'PREPARING', 'READY', 'APPROVED', 'DISMISSED', 'FAILED')),
  score BIGINT NOT NULL CHECK (score BETWEEN 1 AND 10),
  session_id TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, prepared_at TEXT, prepared_by TEXT CHECK (prepared_by IN ('USER', 'PIPELINE')), fill_state TEXT CHECK (fill_state IN ('REQUESTED', 'UNSUPPORTED', 'NO_PROFILE', 'PLAN_LIMIT', 'ERROR')), fill_requested_at TEXT, prefill_id TEXT,
  UNIQUE (user_id, tenant_id, job_id)
);

CREATE TABLE IF NOT EXISTS "prefill_rehearsals" (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES instant_apply_sessions(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  idempotency_key TEXT NOT NULL,
  form_url TEXT NOT NULL,
  -- Any adapter id of the form <name>-rehearsal; the list lives in code (ats-portals.ts), so a new portal needs no rebuild.
  adapter_id TEXT NOT NULL CHECK (adapter_id ~ '^[a-z].*-rehearsal$' AND length(adapter_id) <= 40),
  mode TEXT NOT NULL DEFAULT 'REHEARSAL' CHECK (mode IN ('REHEARSAL','SUBMIT')),
  consent_scope TEXT NOT NULL CHECK (consent_scope = 'PREFILL_REHEARSAL_NO_SUBMIT'),
  consented_at TEXT NOT NULL,
  submit_consented_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','READY_FOR_REVIEW','NEEDS_USER_INPUT','BLOCKED','FAILED','SUBMITTED','SUBMISSION_UNKNOWN')),
  reason TEXT,
  report_json TEXT,
  screenshot_base64 TEXT,
  attempts BIGINT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_until TEXT,
  submitted BIGINT NOT NULL DEFAULT 0 CHECK (submitted IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  plan_fingerprint TEXT,
  -- Id of the reviewed rehearsal (same user and session, checked by PrefillRehearsalService.request).
  approved_from TEXT,
  approved_fingerprint TEXT, priority BIGINT NOT NULL DEFAULT 0,
  UNIQUE(user_id,tenant_id,idempotency_key),
  CHECK (mode = 'REHEARSAL' OR submit_consented_at IS NOT NULL),
  CHECK (submitted = 0 OR (mode = 'SUBMIT' AND status = 'SUBMITTED')),
  -- An approval always names the reviewed run and what it filled; only submit runs carry one.
  CHECK (approved_from IS NULL OR (mode = 'SUBMIT' AND approved_fingerprint IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS prefill_reviews (
  rehearsal_id TEXT PRIMARY KEY REFERENCES prefill_rehearsals(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  wrong_fields_json TEXT NOT NULL DEFAULT '[]',
  reviewed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outreach_contacts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES instant_apply_sessions(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  name TEXT CHECK (name IS NULL OR length(name) <= 120),
  title TEXT CHECK (title IS NULL OR length(title) <= 120),
  email TEXT CHECK (email IS NULL OR length(email) <= 254),
  source TEXT NOT NULL CHECK (source IN ('POSTING', 'PAGE', 'SEARCH', 'USER')),
  source_url TEXT,
  evidence TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  CHECK (name IS NOT NULL OR email IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS outreach_drafts (
  session_id TEXT PRIMARY KEY REFERENCES instant_apply_sessions(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  contact_id TEXT REFERENCES outreach_contacts(id) ON DELETE SET NULL DEFERRABLE INITIALLY IMMEDIATE,
  body TEXT NOT NULL CHECK (length(body) <= 3000),
  method TEXT NOT NULL CHECK (method IN ('AI', 'TEMPLATE', 'EDITED')),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS search_chats (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  title TEXT NOT NULL DEFAULT 'New search' CHECK (length(title) <= 120),
  proposal_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS search_chat_messages (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL REFERENCES search_chats(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  seq BIGINT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('USER', 'ASSISTANT')),
  content TEXT NOT NULL CHECK (length(content) <= 4000),
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS search_memory (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  kind TEXT NOT NULL CHECK (kind IN ('ROLE', 'SKILL', 'LOCATION', 'WORK_MODE', 'MIN_PAY', 'SENIORITY', 'INDUSTRY', 'AVOID')),
  value TEXT NOT NULL CHECK (length(value) BETWEEN 1 AND 120),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, tenant_id, kind, value)
);

CREATE TABLE IF NOT EXISTS user_activity_days (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  day TEXT NOT NULL CHECK (length(day) = 10),
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS match_suggestions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  saved_search_id TEXT REFERENCES saved_searches(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  kind TEXT NOT NULL CHECK (kind IN ('LOWER_MINIMUM', 'DROP_LOCATION', 'DROP_WORK_MODE')),
  -- The change, as the search fields it sets (e.g. {"minScore":6}), and what it would have found.
  change_json TEXT NOT NULL,
  expected_matches BIGINT NOT NULL CHECK (expected_matches >= 0),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACCEPTED', 'DISMISSED', 'EXPIRED')),
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE TABLE IF NOT EXISTS support_access (
  id TEXT PRIMARY KEY,
  actor_user_id TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  target_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 500),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ended_at TEXT
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  enabled BIGINT NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
);

CREATE TABLE IF NOT EXISTS agent_settings (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  user_enabled BIGINT NOT NULL DEFAULT 1 CHECK (user_enabled IN (0, 1)),
  admin_allowed BIGINT NOT NULL DEFAULT 1 CHECK (admin_allowed IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (agent_id, user_id)
);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  summary TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_call_usage (
  day TEXT NOT NULL,
  scope TEXT NOT NULL,
  calls BIGINT NOT NULL DEFAULT 0 CHECK (calls >= 0),
  PRIMARY KEY (day, scope)
);

CREATE TABLE IF NOT EXISTS remote_apply_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  channel TEXT NOT NULL CHECK (channel IN ('telegram','mcp')),
  -- Telegram chat to answer in; NULL for MCP (the client polls).
  chat_id TEXT,
  source_url TEXT NOT NULL,
  session_id TEXT REFERENCES instant_apply_sessions(id) ON DELETE SET NULL DEFERRABLE INITIALLY IMMEDIATE,
  rehearsal_id TEXT,
  submit_rehearsal_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('RECEIVED','EXTRACTING','FILLING','REVIEW','SUBMITTING','SUBMITTED','SUBMISSION_UNKNOWN',
    'NEEDS_YOU','EMAIL_APPLY','SKIPPED','FAILED')),
  -- User-facing explanation of the current state (no field values).
  message TEXT,
  -- For EMAIL_APPLY: the address the posting asks applications to be sent to.
  apply_email TEXT,
  -- Last state the user was told about, so a restart re-sends at most one message per state.
  notified_state TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  CHECK (channel <> 'telegram' OR chat_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS telegram_links (
  chat_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  telegram_user_id TEXT NOT NULL,
  -- Screenshots of a filled form show the user's details to Telegram's servers; the user can turn them off.
  send_screenshots BIGINT NOT NULL DEFAULT 1 CHECK (send_screenshots IN (0,1)),
  linked_at TEXT NOT NULL,
  UNIQUE(user_id, tenant_id)
);

CREATE TABLE IF NOT EXISTS telegram_link_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS telegram_updates (
  update_id BIGINT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  received_at TEXT NOT NULL,
  processed_at TEXT,
  attempts BIGINT NOT NULL DEFAULT 0 CHECK (attempts >= 0)
);

CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  name TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS own_ai_keys (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  -- A provider id from the built-in list or the operator's JOBPILOT_OWN_AI_EXTRA_PROVIDERS; never a free-form URL.
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 2 AND 30),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  api_key_enc TEXT NOT NULL CHECK (api_key_enc LIKE 'enc:v1:%'),
  key_last4 TEXT NOT NULL CHECK (length(key_last4) = 4),
  -- ACTIVE: used for this user's calls. REJECTED: the provider refused the key (HTTP 401/403); the platform model is
  -- used again until the user saves a working key.
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','REJECTED')),
  rejected_at TEXT,
  -- The user agreed that their facts and job text go to this provider under their own agreement with it.
  data_use_accepted_at TEXT NOT NULL,
  data_use_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_source_suggestions (
  -- 'greenhouse::acme', 'lever:eu:acme', or 'host:careers.example.com' for a site without a known board.
  key TEXT PRIMARY KEY,
  provider TEXT,
  board TEXT,
  region TEXT,
  host TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'PENDING_CHECK',  -- known board, waiting for the collector's check
    'APPROVED',       -- an operator approved a board that needs review; the collector checks it next
    'NEEDS_REVIEW',   -- an operator decides (unknown site, or a provider without documented terms)
    'ADDED',          -- checked, has jobs, collected for everyone
    'ALREADY_LISTED', -- the registry already has this board
    'EMPTY',          -- real board with no openings; checked again weekly
    'NOT_FOUND',      -- the provider says the board does not exist
    'FAILED',         -- the check failed (network, bad data); retried a few times
    'REJECTED')),     -- an operator said no; never checked or collected
  times_suggested BIGINT NOT NULL DEFAULT 1 CHECK (times_suggested >= 1),
  attempts BIGINT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  jobs_found BIGINT,
  source_id TEXT,
  first_suggested_at TEXT NOT NULL,
  last_suggested_at TEXT NOT NULL,
  checked_at TEXT,
  next_check_at TEXT,
  decided_at TEXT,
  decided_by TEXT,
  note TEXT,
  CHECK ((provider IS NULL) = (board IS NULL))
);

CREATE TABLE IF NOT EXISTS company_details (
  source_id TEXT NOT NULL,
  -- The company as its jobs name it, or '' for every job of a single-company board.
  company TEXT NOT NULL,
  employees BIGINT CHECK (employees > 0),
  employees_year BIGINT,
  facts_checked_at TEXT,
  logo_url TEXT,
  -- When to download logo_url; NULL when there is nothing to download.
  logo_due_at TEXT,
  -- SHA-256 of the image, also its address: a changed logo gets a new one.
  logo_id TEXT,
  logo_type TEXT,
  logo_image BYTEA,
  PRIMARY KEY (source_id, company)
);

CREATE TABLE IF NOT EXISTS daily_digests (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  enabled BIGINT NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_sent_at TEXT
);

CREATE TABLE IF NOT EXISTS cv_rewordings (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  -- SHA-256 of the user's own points and the job text; either changing makes a new row.
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  points_json TEXT NOT NULL,
  -- NULL when the model gave nothing usable and the user's own wording was kept.
  model TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, content_hash)
);

CREATE TABLE IF NOT EXISTS job_embeddings (
  -- Our own key for the vector row: `jobs` has a TEXT id, and its implicit rowid can change on VACUUM.
  vec_rowid BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE,
  -- The job's content_hash when embedded: a changed posting is embedded again.
  content_hash TEXT NOT NULL,
  embedded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_vector_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "service_heartbeats" (
  service TEXT PRIMARY KEY CHECK (service IN ('worker', 'collector', 'backup') OR (service LIKE 'worker:%' AND length(service) <= 64)),
  instance TEXT NOT NULL,
  started_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}' CHECK (length(details_json) <= 4000)
);

CREATE TABLE IF NOT EXISTS ai_answer_cache (
  cache_key TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  model TEXT NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  answer TEXT NOT NULL CHECK (length(answer) <= 20000),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  hits BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS queue_turns (
  queue TEXT NOT NULL CHECK (queue IN ('prefill', 'intake', 'scoring')),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL,
  last_served_at TEXT NOT NULL,
  -- Counts up per queue with every turn: strict order even when two turns fall in the same millisecond.
  served_seq BIGINT NOT NULL,
  PRIMARY KEY (queue, user_id)
);

CREATE TABLE IF NOT EXISTS scoring_claims (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  lease_until TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);

CREATE INDEX IF NOT EXISTS account_tokens_user_purpose_idx ON account_tokens(user_id, purpose);

CREATE INDEX IF NOT EXISTS cv_documents_owner_idx ON cv_documents(user_id, tenant_id);

CREATE INDEX IF NOT EXISTS applications_owner_idx ON applications(user_id, tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS jobs_active_recent_idx ON jobs(active, posted_at DESC, last_seen_at DESC);

CREATE INDEX IF NOT EXISTS jobs_source_idx ON jobs(source_id, external_id);

CREATE INDEX IF NOT EXISTS job_source_runs_recent_idx ON job_source_runs(source_id, started_at DESC);

CREATE INDEX IF NOT EXISTS saved_jobs_owner_idx ON saved_jobs(user_id, tenant_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS jobs_freshness_idx ON jobs(source_id, active, last_seen_at);

CREATE INDEX IF NOT EXISTS application_events_owner_idx ON application_events(user_id, tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS execution_preferences_tenant_idx ON execution_preferences(tenant_id, user_id);

CREATE INDEX IF NOT EXISTS execution_consents_owner_idx ON execution_consents(user_id, tenant_id, scope, expires_at);

CREATE INDEX IF NOT EXISTS instant_apply_sessions_owner_idx
  ON instant_apply_sessions(user_id, tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS instant_apply_sessions_status_idx
  ON instant_apply_sessions(status, updated_at);

CREATE INDEX IF NOT EXISTS instant_apply_outbox_ready_idx
  ON instant_apply_outbox(status, available_at, lease_until);

CREATE INDEX IF NOT EXISTS extension_authorization_codes_expiry_idx
  ON extension_authorization_codes(expires_at);

CREATE INDEX IF NOT EXISTS extension_access_tokens_owner_idx
  ON extension_access_tokens(user_id, tenant_id, expires_at);

CREATE INDEX IF NOT EXISTS idx_application_outcomes_owner_created
  ON application_outcomes(tenant_id, user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_application_outcomes_application
  ON application_outcomes(tenant_id, user_id, application_id, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_outcome_audit_owner_time
  ON application_outcome_audit(tenant_id, user_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS generated_materials_owner_idx ON generated_materials(user_id, tenant_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS generated_materials_session_idx ON generated_materials(instant_apply_session_id);

CREATE UNIQUE INDEX IF NOT EXISTS profile_facts_scope_unique ON profile_facts(id,user_id,tenant_id);

CREATE UNIQUE INDEX IF NOT EXISTS cv_documents_scope_unique ON cv_documents(id,user_id,tenant_id);

CREATE INDEX IF NOT EXISTS candidate_profiles_owner_idx ON candidate_profiles(user_id,tenant_id,updated_at DESC);

CREATE INDEX IF NOT EXISTS candidate_profile_facts_owner_idx ON candidate_profile_facts(user_id,tenant_id,profile_id,position);

CREATE INDEX IF NOT EXISTS candidate_profile_cvs_owner_idx ON candidate_profile_cv_documents(user_id,tenant_id,profile_id,position);

CREATE INDEX IF NOT EXISTS candidate_profile_session_owner_idx ON candidate_profile_session_snapshots(user_id,tenant_id,profile_id);

CREATE INDEX IF NOT EXISTS generation_consents_session_idx ON generation_consents(session_id,user_id,tenant_id,expires_at);

CREATE UNIQUE INDEX IF NOT EXISTS billing_accounts_customer_idx ON billing_accounts(customer_code) WHERE customer_code IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS billing_accounts_subscription_idx ON billing_accounts(subscription_code) WHERE subscription_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS instant_apply_outbox_claim_idx
  ON instant_apply_outbox(status, available_at, lease_until, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS oauth_identities_user_provider_idx ON oauth_identities(user_id, provider);

CREATE INDEX IF NOT EXISTS admin_audit_log_created_idx ON admin_audit_log(created_at);

CREATE INDEX IF NOT EXISTS jobs_dedupe_key_idx ON jobs(dedupe_key);

CREATE INDEX IF NOT EXISTS saved_searches_owner_idx ON saved_searches(user_id, tenant_id, active);

CREATE INDEX IF NOT EXISTS job_scores_rank_idx ON job_scores(user_id, tenant_id, score DESC, scored_at DESC);

CREATE INDEX IF NOT EXISTS job_scores_ai_day_idx ON job_scores(user_id, tenant_id, method, scored_at);

CREATE INDEX IF NOT EXISTS application_queue_owner_idx ON application_queue(user_id, tenant_id, status, score DESC);

CREATE INDEX IF NOT EXISTS application_queue_prepared_idx ON application_queue(user_id, tenant_id, prepared_at);

CREATE INDEX IF NOT EXISTS application_queue_fill_idx ON application_queue(user_id, tenant_id, fill_requested_at);

CREATE INDEX IF NOT EXISTS prefill_reviews_owner_idx ON prefill_reviews(user_id, tenant_id, reviewed_at);

CREATE INDEX IF NOT EXISTS outreach_contacts_session_idx ON outreach_contacts(session_id, user_id, tenant_id);

CREATE INDEX IF NOT EXISTS search_chats_owner_idx ON search_chats(user_id, tenant_id, updated_at);

CREATE INDEX IF NOT EXISTS search_chats_expiry_idx ON search_chats(expires_at);

CREATE UNIQUE INDEX IF NOT EXISTS search_chat_messages_order_idx ON search_chat_messages(chat_id, seq);

CREATE INDEX IF NOT EXISTS user_activity_days_day_idx ON user_activity_days(day);

CREATE INDEX IF NOT EXISTS match_suggestions_owner_idx ON match_suggestions(user_id, tenant_id, status, created_at);

CREATE INDEX IF NOT EXISTS jobs_listing_idx ON jobs(active, COALESCE(posted_at, last_seen_at) DESC, id);

CREATE INDEX IF NOT EXISTS support_access_target_idx ON support_access(target_user_id, created_at);

CREATE INDEX IF NOT EXISTS agent_runs_user_idx ON agent_runs(user_id, agent_id, created_at);

CREATE INDEX IF NOT EXISTS agent_runs_created_idx ON agent_runs(created_at);

CREATE INDEX IF NOT EXISTS prefill_rehearsals_work_idx ON prefill_rehearsals(status,created_at);

CREATE INDEX IF NOT EXISTS prefill_rehearsals_session_idx ON prefill_rehearsals(session_id,user_id,tenant_id,created_at DESC);

CREATE INDEX IF NOT EXISTS remote_apply_work_idx ON remote_apply_requests(state, updated_at);

CREATE INDEX IF NOT EXISTS remote_apply_owner_idx ON remote_apply_requests(user_id, tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS telegram_link_codes_owner_idx ON telegram_link_codes(user_id, tenant_id);

CREATE INDEX IF NOT EXISTS telegram_updates_pending_idx ON telegram_updates(processed_at, update_id);

CREATE INDEX IF NOT EXISTS api_tokens_owner_idx ON api_tokens(user_id, tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS own_ai_keys_tenant_idx ON own_ai_keys(tenant_id, user_id);

CREATE INDEX IF NOT EXISTS job_source_suggestions_work_idx ON job_source_suggestions(status, next_check_at);

CREATE INDEX IF NOT EXISTS company_details_logo_idx ON company_details(logo_id);

CREATE INDEX IF NOT EXISTS cv_rewordings_tenant_idx ON cv_rewordings(tenant_id, user_id);

CREATE INDEX IF NOT EXISTS ai_answer_cache_expiry ON ai_answer_cache (expires_at);

CREATE INDEX IF NOT EXISTS ai_answer_cache_user ON ai_answer_cache (user_id) WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS queue_turns_tenant ON queue_turns (queue, tenant_id, served_seq);

CREATE INDEX IF NOT EXISTS queue_turns_seq ON queue_turns (queue, served_seq);

CREATE INDEX IF NOT EXISTS prefill_rehearsals_turn_idx ON prefill_rehearsals (status, user_id, tenant_id, priority, created_at);

CREATE INDEX IF NOT EXISTS scoring_claims_lease ON scoring_claims (lease_until);


-- ---- PostgreSQL-only ----

-- Email is unique ignoring case (the app also stores and looks up emails in lowercase).
CREATE UNIQUE INDEX users_email_lower ON users (lower(email));

-- Job search: the app matches lower(column) LIKE '%word%'. Trigram indexes answer exactly that, so no separate
-- search table or triggers are needed (SQLite uses an FTS5 trigram table kept current by triggers instead).
CREATE INDEX jobs_title_trgm ON jobs USING gin (lower(title) gin_trgm_ops);
CREATE INDEX jobs_company_trgm ON jobs USING gin (lower(company) gin_trgm_ops);
CREATE INDEX jobs_description_trgm ON jobs USING gin (lower(COALESCE(description, '')) gin_trgm_ops);
CREATE INDEX jobs_location_trgm ON jobs USING gin (lower(COALESCE(location, '')) gin_trgm_ops);

-- Starter rows the SQLite migrations insert (032, 035, 038): the agents, on until an admin turns one off.
INSERT INTO agents (id) VALUES ('scorer'), ('coach'), ('preparer'), ('filler'), ('assistant'), ('navigator') ON CONFLICT (id) DO NOTHING;

-- Meaning search: job_vectors (pgvector) is created by the app when vector search is on, with the model's
-- dimensions (packages/vector-search/src/vector-index.ts), like SQLite's vec0 table.

INSERT INTO schema_migrations (version, applied_at) SELECT v, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM generate_series(1, 49) AS v
  ON CONFLICT (version) DO NOTHING;

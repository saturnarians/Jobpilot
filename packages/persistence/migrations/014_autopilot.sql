-- Autopilot (docs/features/autopilot.md): submit mode for rehearsals and user-saved answers. All features are off by
-- default; this schema only makes them representable. SQLite cannot alter CHECK constraints, so the rehearsal
-- table is rebuilt (run once through rebuildOnce).
CREATE TABLE prefill_rehearsals_new (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  form_url TEXT NOT NULL,
  adapter_id TEXT NOT NULL CHECK (adapter_id IN ('greenhouse-rehearsal','lever-rehearsal')),
  mode TEXT NOT NULL DEFAULT 'REHEARSAL' CHECK (mode IN ('REHEARSAL','SUBMIT')),
  consent_scope TEXT NOT NULL CHECK (consent_scope = 'PREFILL_REHEARSAL_NO_SUBMIT'),
  consented_at TEXT NOT NULL,
  submit_consented_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','READY_FOR_REVIEW','NEEDS_USER_INPUT','BLOCKED','FAILED','SUBMITTED','SUBMISSION_UNKNOWN')),
  reason TEXT,
  report_json TEXT,
  screenshot_base64 TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_until TEXT,
  submitted INTEGER NOT NULL DEFAULT 0 CHECK (submitted IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(user_id,tenant_id,idempotency_key),
  CHECK (mode = 'REHEARSAL' OR submit_consented_at IS NOT NULL),
  CHECK (submitted = 0 OR (mode = 'SUBMIT' AND status = 'SUBMITTED'))
);
INSERT INTO prefill_rehearsals_new(id,session_id,user_id,tenant_id,idempotency_key,form_url,adapter_id,mode,consent_scope,consented_at,status,reason,
  report_json,screenshot_base64,attempts,lease_until,submitted,created_at,updated_at,completed_at)
  SELECT id,session_id,user_id,tenant_id,idempotency_key,form_url,adapter_id,'REHEARSAL',consent_scope,consented_at,status,reason,
  report_json,screenshot_base64,attempts,lease_until,0,created_at,updated_at,completed_at FROM prefill_rehearsals;
DROP TABLE prefill_rehearsals;
ALTER TABLE prefill_rehearsals_new RENAME TO prefill_rehearsals;
CREATE INDEX IF NOT EXISTS prefill_rehearsals_work_idx ON prefill_rehearsals(status,created_at);
CREATE INDEX IF NOT EXISTS prefill_rehearsals_session_idx ON prefill_rehearsals(session_id,user_id,tenant_id,created_at DESC);

-- Answers the user typed themselves: either a remembered screening question or a category default
-- (work authorization, sponsorship, salary, notice, relocation, EEO). Never inferred.
CREATE TABLE IF NOT EXISTS application_answers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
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

-- Stored portal logins, encrypted with JOBPILOT_DATA_ENCRYPTION_KEY. Passwords are never returned by the API,
-- logged, or sent to any model.
CREATE TABLE IF NOT EXISTS ats_credentials (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  host TEXT NOT NULL CHECK (length(host) BETWEEN 3 AND 253),
  username_encrypted TEXT NOT NULL CHECK (username_encrypted LIKE 'enc:v1:%'),
  password_encrypted TEXT NOT NULL CHECK (password_encrypted LIKE 'enc:v1:%'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id,tenant_id,host)
);

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (14,CURRENT_TIMESTAMP);

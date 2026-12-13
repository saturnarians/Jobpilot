-- Approved submit (docs/adr/0003-approved-submit-from-review.md) and adapters defined in code (ats-portals.ts).
-- A SUBMIT run can now come from a reviewed rehearsal (approved_from). The rehearsal stores a fingerprint of what it
-- filled (plan_fingerprint: field labels, sources and value hashes, never values); the submit run copies it into
-- approved_fingerprint and only clicks submit when its own fill produces the same fingerprint.
-- SQLite cannot alter CHECK constraints, so the table is rebuilt (rebuildOnce), keeping every row and column.
CREATE TABLE prefill_rehearsals_new (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  form_url TEXT NOT NULL,
  -- Any adapter id of the form <name>-rehearsal; the list lives in code (ats-portals.ts), so a new portal needs no rebuild.
  adapter_id TEXT NOT NULL CHECK (adapter_id GLOB '[a-z]*-rehearsal' AND length(adapter_id) <= 40),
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
  plan_fingerprint TEXT,
  -- Id of the reviewed rehearsal (same user and session, checked by PrefillRehearsalService.request).
  approved_from TEXT,
  approved_fingerprint TEXT,
  UNIQUE(user_id,tenant_id,idempotency_key),
  CHECK (mode = 'REHEARSAL' OR submit_consented_at IS NOT NULL),
  CHECK (submitted = 0 OR (mode = 'SUBMIT' AND status = 'SUBMITTED')),
  -- An approval always names the reviewed run and what it filled; only submit runs carry one.
  CHECK (approved_from IS NULL OR (mode = 'SUBMIT' AND approved_fingerprint IS NOT NULL))
);
INSERT INTO prefill_rehearsals_new(id,session_id,user_id,tenant_id,idempotency_key,form_url,adapter_id,mode,consent_scope,consented_at,submit_consented_at,status,reason,
  report_json,screenshot_base64,attempts,lease_until,submitted,created_at,updated_at,completed_at)
  SELECT id,session_id,user_id,tenant_id,idempotency_key,form_url,adapter_id,mode,consent_scope,consented_at,submit_consented_at,status,reason,
  report_json,screenshot_base64,attempts,lease_until,submitted,created_at,updated_at,completed_at FROM prefill_rehearsals;
DROP TABLE prefill_rehearsals;
ALTER TABLE prefill_rehearsals_new RENAME TO prefill_rehearsals;
CREATE INDEX IF NOT EXISTS prefill_rehearsals_work_idx ON prefill_rehearsals(status,created_at);
CREATE INDEX IF NOT EXISTS prefill_rehearsals_session_idx ON prefill_rehearsals(session_id,user_id,tenant_id,created_at DESC);

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (34,CURRENT_TIMESTAMP);

-- Prefill rehearsals (docs/features/prefill-rehearsal.md). Each row is both the user-visible record and its own
-- durable work item: QUEUED rows, and RUNNING rows whose lease expired, are claimed by the in-process worker.
-- Portable types only (TEXT/INTEGER) so the deferred PostgreSQL port can reuse this file unchanged.
CREATE TABLE IF NOT EXISTS prefill_rehearsals (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES instant_apply_sessions(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  form_url TEXT NOT NULL,
  adapter_id TEXT NOT NULL CHECK (adapter_id IN ('greenhouse-rehearsal','lever-rehearsal')),
  consent_scope TEXT NOT NULL CHECK (consent_scope = 'PREFILL_REHEARSAL_NO_SUBMIT'),
  consented_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','READY_FOR_REVIEW','NEEDS_USER_INPUT','BLOCKED','FAILED')),
  reason TEXT,
  -- Field report without values (labels, statuses, fact keys); values stay in the profile tables.
  report_json TEXT,
  -- Base64 PNG, capped by the service and cleared by retention.
  screenshot_base64 TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_until TEXT,
  submitted INTEGER NOT NULL DEFAULT 0 CHECK (submitted = 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(user_id,tenant_id,idempotency_key)
);
CREATE INDEX IF NOT EXISTS prefill_rehearsals_work_idx ON prefill_rehearsals(status,created_at);
CREATE INDEX IF NOT EXISTS prefill_rehearsals_session_idx ON prefill_rehearsals(session_id,user_id,tenant_id,created_at DESC);

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (13,CURRENT_TIMESTAMP);

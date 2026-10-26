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

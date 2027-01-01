-- Opportunities: the same change as migrations/050_opportunities.sql (docs/features/opportunities.md).
CREATE TABLE IF NOT EXISTS opportunities (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('SCHOLARSHIP', 'GRANT', 'FELLOWSHIP')),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 200),
  official_url TEXT NOT NULL CHECK (length(official_url) BETWEEN 9 AND 2048),
  summary TEXT CHECK (summary IS NULL OR length(summary) <= 2000),
  deadline TEXT CHECK (deadline IS NULL OR deadline ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  rolling BIGINT NOT NULL DEFAULT 0 CHECK (rolling IN (0, 1)),
  amount TEXT CHECK (amount IS NULL OR length(amount) <= 200),
  level TEXT NOT NULL DEFAULT 'ANY' CHECK (level IN ('ANY', 'UNDERGRADUATE', 'MASTERS', 'PHD', 'POSTDOC', 'PROFESSIONAL')),
  countries TEXT CHECK (countries IS NULL OR length(countries) <= 300),
  application_fee TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (application_fee IN ('NONE', 'FEE', 'UNKNOWN')),
  ai_policy TEXT NOT NULL DEFAULT 'NOT_STATED' CHECK (ai_policy IN ('BANNED', 'DISCLOSE', 'ALLOWED', 'NOT_STATED')),
  requirements_json TEXT NOT NULL DEFAULT '[]' CHECK (length(requirements_json) <= 4000),
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((user_id IS NULL) = (tenant_id IS NULL)),
  CHECK (deadline IS NOT NULL OR rolling = 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS opportunities_shared_url ON opportunities (official_url) WHERE user_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS opportunities_private_url ON opportunities (user_id, official_url) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS opportunities_deadline ON opportunities (deadline);

CREATE TABLE IF NOT EXISTS opportunity_saves (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, opportunity_id)
);
CREATE INDEX IF NOT EXISTS opportunity_saves_opportunity ON opportunity_saves (opportunity_id);

CREATE TABLE IF NOT EXISTS opportunity_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFERRABLE INITIALLY IMMEDIATE,
  kinds TEXT NOT NULL DEFAULT 'SCHOLARSHIP,GRANT,FELLOWSHIP' CHECK (length(kinds) <= 60),
  no_fee_only BIGINT NOT NULL DEFAULT 0 CHECK (no_fee_only IN (0, 1)),
  warn_days BIGINT NOT NULL DEFAULT 14 CHECK (warn_days BETWEEN 1 AND 90),
  updated_at TEXT NOT NULL
);


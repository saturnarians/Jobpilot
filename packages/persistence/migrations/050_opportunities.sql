-- Opportunities (docs/features/opportunities.md): scholarships, grants and fellowships from official program pages.
-- user_id NULL: shared with everyone (added by an admin). user_id set: private to the user who pasted it, and part of
-- their account export and deletion like every table with a user_id column.
-- A listing always has a deadline or is explicitly rolling: an unknown deadline is never saved.
-- JobPilot never writes application text for these (many programs refuse AI-written applications): there is no
-- draft, fill or submit path, and ai_policy records what the program says.
CREATE TABLE IF NOT EXISTS opportunities (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('SCHOLARSHIP', 'GRANT', 'FELLOWSHIP')),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  provider TEXT NOT NULL CHECK (length(provider) BETWEEN 1 AND 200),
  official_url TEXT NOT NULL CHECK (length(official_url) BETWEEN 9 AND 2048),
  summary TEXT CHECK (summary IS NULL OR length(summary) <= 2000),
  deadline TEXT CHECK (deadline IS NULL OR deadline GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  rolling INTEGER NOT NULL DEFAULT 0 CHECK (rolling IN (0, 1)),
  amount TEXT CHECK (amount IS NULL OR length(amount) <= 200),
  level TEXT NOT NULL DEFAULT 'ANY' CHECK (level IN ('ANY', 'UNDERGRADUATE', 'MASTERS', 'PHD', 'POSTDOC', 'PROFESSIONAL')),
  countries TEXT CHECK (countries IS NULL OR length(countries) <= 300),
  application_fee TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (application_fee IN ('NONE', 'FEE', 'UNKNOWN')),
  ai_policy TEXT NOT NULL DEFAULT 'NOT_STATED' CHECK (ai_policy IN ('BANNED', 'DISCLOSE', 'ALLOWED', 'NOT_STATED')),
  requirements_json TEXT NOT NULL DEFAULT '[]' CHECK (length(requirements_json) <= 4000),
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT REFERENCES tenants(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((user_id IS NULL) = (tenant_id IS NULL)),
  CHECK (deadline IS NOT NULL OR rolling = 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS opportunities_shared_url ON opportunities (official_url) WHERE user_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS opportunities_private_url ON opportunities (user_id, official_url) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS opportunities_deadline ON opportunities (deadline);

-- Saved (starred) listings: the Closing soon card shows these first.
CREATE TABLE IF NOT EXISTS opportunity_saves (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  opportunity_id TEXT NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, opportunity_id)
);
CREATE INDEX IF NOT EXISTS opportunity_saves_opportunity ON opportunity_saves (opportunity_id);

-- What the Opportunities page shows by default, set on that page.
CREATE TABLE IF NOT EXISTS opportunity_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kinds TEXT NOT NULL DEFAULT 'SCHOLARSHIP,GRANT,FELLOWSHIP' CHECK (length(kinds) <= 60),
  no_fee_only INTEGER NOT NULL DEFAULT 0 CHECK (no_fee_only IN (0, 1)),
  warn_days INTEGER NOT NULL DEFAULT 14 CHECK (warn_days BETWEEN 1 AND 90),
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (50, CURRENT_TIMESTAMP);

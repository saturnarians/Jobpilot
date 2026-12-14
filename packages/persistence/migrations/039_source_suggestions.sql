-- Pasted links become job sources (docs/features/job-sources.md → "Sources suggested by pasted links").
-- When a user pastes a job link on a company board JobPilot already knows how to read (Greenhouse, Lever, Ashby,
-- SmartRecruiters, Personio, ...), the board is suggested here. The collector checks it through the provider's
-- public feed and, when it has jobs, collects it for everyone. Other sites wait here for an operator.
--
-- Privacy: a row records the board or host only. Who pasted it is never stored.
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
  times_suggested INTEGER NOT NULL DEFAULT 1 CHECK (times_suggested >= 1),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  jobs_found INTEGER,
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
CREATE INDEX IF NOT EXISTS job_source_suggestions_work_idx ON job_source_suggestions(status, next_check_at);

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (39,CURRENT_TIMESTAMP);

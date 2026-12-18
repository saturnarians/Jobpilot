-- Company logos and sizes shown on job cards (docs/features/job-sources.md → "Company logos and sizes").
-- Filled by the collector (services/collector/jobpilot_collector/companies.py); logos are served by JobPilot itself,
-- so opening a job never tells another site who is looking at it.
CREATE TABLE IF NOT EXISTS company_details (
  source_id TEXT NOT NULL,
  -- The company as its jobs name it, or '' for every job of a single-company board.
  company TEXT NOT NULL,
  employees INTEGER CHECK (employees > 0),
  employees_year INTEGER,
  facts_checked_at TEXT,
  logo_url TEXT,
  -- When to download logo_url; NULL when there is nothing to download.
  logo_due_at TEXT,
  -- SHA-256 of the image, also its address: a changed logo gets a new one.
  logo_id TEXT,
  logo_type TEXT,
  logo_image BLOB,
  PRIMARY KEY (source_id, company)
);
CREATE INDEX IF NOT EXISTS company_details_logo_idx ON company_details(logo_id);

INSERT OR IGNORE INTO schema_migrations(version,applied_at) VALUES (41,CURRENT_TIMESTAMP);

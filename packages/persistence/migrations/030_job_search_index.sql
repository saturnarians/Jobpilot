-- Indexed job search (docs/operations/load-testing.md#search). Search used to scan every job twice per request
-- (LIKE '%…%' on title, company and description, plus a COUNT), which blocked the API's only thread.
--
-- job_search is an FTS5 trigram index: every 3-letter piece of the text, so it answers "contains this text anywhere",
-- the same question LIKE '%…%' asks. detail=none keeps it about the size of the text; it returns candidates that
-- contain all the 3-letter pieces, and the original LIKE then checks each one exactly, so results do not change.
--
-- FTS rows are keyed by job_search_ids.rowid, an INTEGER PRIMARY KEY, so VACUUM and VACUUM INTO (backups) keep it
-- stable; jobs' own hidden rowid could be renumbered. Triggers keep the index in step with every writer, including
-- the Python collector, and re-index only when the text really changes (the collector rewrites it on every sighting).
CREATE TABLE IF NOT EXISTS job_search_ids (
  rowid INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE
);
CREATE VIRTUAL TABLE IF NOT EXISTS job_search USING fts5(title, company, description, tokenize = 'trigram', detail = none);

INSERT INTO job_search_ids(job_id) SELECT id FROM jobs WHERE id NOT IN (SELECT job_id FROM job_search_ids);
INSERT INTO job_search(rowid, title, company, description)
  SELECT m.rowid, j.title, j.company, COALESCE(j.description, '') FROM jobs j JOIN job_search_ids m ON m.job_id = j.id;

CREATE TRIGGER IF NOT EXISTS jobs_search_insert AFTER INSERT ON jobs BEGIN
  INSERT INTO job_search_ids(job_id) VALUES (new.id);
  INSERT INTO job_search(rowid, title, company, description)
    VALUES ((SELECT rowid FROM job_search_ids WHERE job_id = new.id), new.title, new.company, COALESCE(new.description, ''));
END;
CREATE TRIGGER IF NOT EXISTS jobs_search_update AFTER UPDATE OF title, company, description ON jobs
  WHEN old.title IS NOT new.title OR old.company IS NOT new.company OR old.description IS NOT new.description BEGIN
  UPDATE job_search SET title = new.title, company = new.company, description = COALESCE(new.description, '')
    WHERE rowid = (SELECT rowid FROM job_search_ids WHERE job_id = new.id);
END;
CREATE TRIGGER IF NOT EXISTS jobs_search_delete AFTER DELETE ON jobs BEGIN
  DELETE FROM job_search WHERE rowid = (SELECT rowid FROM job_search_ids WHERE job_id = old.id);
  DELETE FROM job_search_ids WHERE job_id = old.id;
END;

-- Listing order (newest first) as an index, so a page of 20 reads about 20 rows instead of sorting every match.
CREATE INDEX IF NOT EXISTS jobs_listing_idx ON jobs(active, COALESCE(posted_at, last_seen_at) DESC, id);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (30, CURRENT_TIMESTAMP);

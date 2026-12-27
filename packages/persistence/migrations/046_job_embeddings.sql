-- Hybrid search (docs/features/hybrid-search.md): which jobs have a meaning vector, and for which model.
-- The vectors themselves live in the `job_vectors` vec0 table (sqlite-vec), created at runtime by
-- packages/vector-search/src/vector-index.ts once the model's size is known. Off unless JOBPILOT_VECTOR_SEARCH is set.
CREATE TABLE IF NOT EXISTS job_embeddings (
  -- Our own key for the vector row: `jobs` has a TEXT id, and its implicit rowid can change on VACUUM.
  vec_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL UNIQUE,
  -- The job's content_hash when embedded: a changed posting is embedded again.
  content_hash TEXT NOT NULL,
  embedded_at TEXT NOT NULL
);

-- One row per setting: the model and vector size the stored vectors were made with. A different model means
-- every vector is rebuilt (vectors from two models cannot be compared).
CREATE TABLE IF NOT EXISTS job_vector_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (46, CURRENT_TIMESTAMP);

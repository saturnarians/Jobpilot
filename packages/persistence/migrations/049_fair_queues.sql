-- Tenant-aware, durable job orchestration (docs/operations/orchestration.md).

-- What a person clicked (0) goes before what the pipeline queued on its own (1). Existing rows count as clicks.
ALTER TABLE prefill_rehearsals ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
ALTER TABLE instant_apply_outbox ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;

-- When each user was last served by each queue. Taking turns used to scan every user's whole history of jobs on
-- every claim (27 ms to pick with 20,000 forms waiting, growing with history); this small table replaces that (8 ms).
CREATE TABLE IF NOT EXISTS queue_turns (
  queue TEXT NOT NULL CHECK (queue IN ('prefill', 'intake', 'scoring')),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  last_served_at TEXT NOT NULL,
  -- Counts up per queue with every turn: strict order even when two turns fall in the same millisecond.
  served_seq INTEGER NOT NULL,
  PRIMARY KEY (queue, user_id)
);
CREATE INDEX IF NOT EXISTS queue_turns_tenant ON queue_turns (queue, tenant_id, served_seq);
CREATE INDEX IF NOT EXISTS queue_turns_seq ON queue_turns (queue, served_seq);

-- Ready work grouped by user straight from an index, without reading finished rows.
CREATE INDEX IF NOT EXISTS prefill_rehearsals_turn_idx ON prefill_rehearsals (status, user_id, tenant_id, priority, created_at);

-- Which worker process is scoring which user, until when. It replaces a per-process list, so two worker-ai
-- processes never score the same user at once (paying for the same AI calls twice), and a crashed one's users are
-- picked up when the lease ends.
CREATE TABLE IF NOT EXISTS scoring_claims (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  lease_until TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS scoring_claims_lease ON scoring_claims (lease_until);

INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (49, CURRENT_TIMESTAMP);

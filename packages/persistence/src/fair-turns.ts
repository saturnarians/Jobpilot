/**
 * Taking turns across tenants and users (docs/operations/orchestration.md). Every queue picks whose turn it is in
 * the same order:
 *
 *   1. tenants under their fair share of running jobs before tenants at it (a soft cap: a tenant at its share is
 *      still served when nobody else is waiting, so a lone user gets every lane);
 *   2. what a person clicked before what the pipeline queued on its own (priority 0 before 1);
 *   3. the tenant with the fewest jobs running, then the one served longest ago;
 *   4. the user with the fewest jobs running, then the one served longest ago;
 *   5. the oldest waiting job.
 *
 * "Served" is recorded in queue_turns when a job is claimed, as a number counting up per queue, so the order never
 * reads finished work and two turns in the same millisecond still have an order.
 */
import type { QueryExecutor } from './database-port.ts';

export type TurnQueue = 'prefill' | 'intake' | 'scoring';

/** Priority of new work: what the pipeline queued on its own ("queue:" keys) waits behind what a person asked for. */
export const priorityOf = (idempotencyKey: string): 0 | 1 => (idempotencyKey.startsWith('queue:') ? 1 : 0);

/**
 * The ORDER BY for picking a turn, given a `ready` row r (user_id, tenant_id, priority, first) and `running` counts
 * per tenant (t.running) and per user (u.running). $share is the tenant fair share.
 */
export function turnOrder(queue: TurnQueue, share: string): string {
  return `COALESCE(t.running, 0) >= ${share}, r.priority, COALESCE(t.running, 0),
    COALESCE((SELECT MAX(x.served_seq) FROM queue_turns x WHERE x.queue = '${queue}' AND x.tenant_id = r.tenant_id), 0),
    COALESCE(u.running, 0), COALESCE(q.served_seq, 0), r.first`;
}

export async function recordTurn(tx: QueryExecutor, queue: TurnQueue, userId: string, tenantId: string, at: string): Promise<void> {
  // Inside the claim's transaction (the write lock), so the next number is never taken twice.
  await tx.execute(`INSERT INTO queue_turns (queue, user_id, tenant_id, last_served_at, served_seq)
    VALUES ($1, $2, $3, $4, COALESCE((SELECT MAX(served_seq) FROM queue_turns WHERE queue = $1), 0) + 1)
    ON CONFLICT (queue, user_id) DO UPDATE SET tenant_id = excluded.tenant_id, last_served_at = excluded.last_served_at, served_seq = excluded.served_seq`, [queue, userId, tenantId, at]);
}

/**
 * JOBPILOT_TENANT_FAIR_SHARE: running jobs per tenant, in each queue, before other tenants go first (default 2).
 * A tenant is one person today; a team or school sharing a tenant shares this.
 */
export function readTenantFairShare(env: Record<string, string | undefined> = process.env): number {
  const raw = env.JOBPILOT_TENANT_FAIR_SHARE?.trim();
  if (!raw) return 2;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 1000) throw new Error('JOBPILOT_TENANT_FAIR_SHARE must be a whole number from 1 to 1000.');
  return value;
}

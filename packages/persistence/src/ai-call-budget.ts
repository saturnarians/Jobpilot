/**
 * The shared AI call budget (docs/operations/ai-budget.md): one count in the database for every process, so the daily
 * limit holds when the API and the worker both call the model, and a restart or deploy does not reset it.
 *
 * Each call is checked and counted in one transaction (SQLite: BEGIN IMMEDIATE, so processes take turns):
 *   1. the user's share for today (if the call is for a user and a share is set),
 *   2. the total for today; if that is full, the user's count is rolled back too,
 *   3. the purpose count, for the status page.
 */
import type { AiCallScope, AiPurpose, AiUsage, BudgetDecision, CallBudget } from '../../generation/src/text-generation.ts';
import { AI_PURPOSES, utcDay } from '../../generation/src/text-generation.ts';
import type { DatabasePort, QueryExecutor } from './database-port.ts';

const KEEP_DAYS = 35;
class Refused extends Error {
  readonly decision: Exclude<BudgetDecision, 'OK'>;
  constructor(decision: Exclude<BudgetDecision, 'OK'>) { super(decision); this.decision = decision; }
}

export class DatabaseCallBudget implements CallBudget {
  readonly limit: number;
  readonly perUserLimit: number | null;
  readonly #database: DatabasePort;
  readonly #now: () => Date;
  #prunedOn = '';

  constructor(database: DatabasePort, limits: { limit: number; perUserLimit: number | null }, now: () => Date = () => new Date()) {
    this.#database = database; this.limit = limits.limit; this.perUserLimit = limits.perUserLimit; this.#now = now;
  }

  async consume(scope: AiCallScope): Promise<BudgetDecision> {
    const day = utcDay(this.#now());
    if (this.limit <= 0) return 'DAILY_LIMIT';
    await this.#prune(day);
    try {
      await this.#database.transaction(async (tx) => {
        if (scope.userId && this.perUserLimit !== null) {
          if (!await this.#take(tx, day, `user:${scope.userId}`, this.perUserLimit)) throw new Refused('USER_LIMIT');
        }
        // Throwing rolls back the user's count taken above: a refused call is not counted anywhere.
        if (!await this.#take(tx, day, 'all', this.limit)) throw new Refused('DAILY_LIMIT');
        await tx.execute(`INSERT INTO ai_call_usage (day, scope, calls) VALUES ($1, $2, 1)
          ON CONFLICT (day, scope) DO UPDATE SET calls = ai_call_usage.calls + 1`, [day, `purpose:${scope.purpose}`]);
      });
      return 'OK';
    } catch (error) {
      if (error instanceof Refused) return error.decision;
      throw error;
    }
  }

  async standing(userId: string): Promise<BudgetDecision> {
    const day = utcDay(this.#now());
    if (this.limit <= 0) return 'DAILY_LIMIT';
    const rows = await this.#database.query<{ scope: string; calls: number }>('SELECT scope, calls FROM ai_call_usage WHERE day = $1 AND scope IN ($2, $3)',
      [day, 'all', `user:${userId}`]);
    const calls = (scope: string) => Number(rows.find((row) => row.scope === scope)?.calls ?? 0);
    if (this.perUserLimit !== null && calls(`user:${userId}`) >= this.perUserLimit) return 'USER_LIMIT';
    return calls('all') >= this.limit ? 'DAILY_LIMIT' : 'OK';
  }

  async usage(): Promise<AiUsage> {
    const day = utcDay(this.#now());
    const rows = await this.#database.query<{ scope: string; calls: number }>('SELECT scope, calls FROM ai_call_usage WHERE day = $1', [day]);
    const byPurpose: Partial<Record<AiPurpose, number>> = {};
    let used = 0, usersAtLimit = 0;
    for (const row of rows) {
      const calls = Number(row.calls);
      if (row.scope === 'all') used = calls;
      else if (row.scope.startsWith('purpose:')) {
        const purpose = row.scope.slice('purpose:'.length) as AiPurpose;
        if ((AI_PURPOSES as readonly string[]).includes(purpose)) byPurpose[purpose] = calls;
      } else if (row.scope.startsWith('user:') && this.perUserLimit !== null && calls >= this.perUserLimit) usersAtLimit++;
    }
    return { day, used, limit: this.limit, perUserLimit: this.perUserLimit, byPurpose, usersAtLimit };
  }

  /** Adds one call to `scope` if it is under `limit`; false when it is full. */
  async #take(tx: QueryExecutor, day: string, scope: string, limit: number): Promise<boolean> {
    await tx.execute('INSERT INTO ai_call_usage (day, scope, calls) VALUES ($1, $2, 0) ON CONFLICT (day, scope) DO NOTHING', [day, scope]);
    const taken = await tx.execute('UPDATE ai_call_usage SET calls = calls + 1 WHERE day = $1 AND scope = $2 AND calls < $3', [day, scope, limit]);
    return taken.changes === 1;
  }

  /** Once a day per process: drop rows older than KEEP_DAYS (per-user rows are one per active user per day). */
  async #prune(day: string): Promise<void> {
    if (this.#prunedOn === day) return;
    this.#prunedOn = day;
    const cutoff = utcDay(new Date(Date.parse(`${day}T00:00:00Z`) - KEEP_DAYS * 86_400_000));
    await this.#database.execute('DELETE FROM ai_call_usage WHERE day < $1', [cutoff]);
  }
}

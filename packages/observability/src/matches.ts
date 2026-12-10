/**
 * Matches per user (docs/operations/monitoring.md#matches): how many jobs JobPilot put in each user's queue over
 * the last N days. Totals only leave this module; never user ids or emails.
 *
 * A "match" = a job the scoring pass queued for the user (it cleared their saved search's minimum score). Jobs a
 * user dismissed straight from the job list, without ever being queued, are not matches.
 *
 * Who counts: accounts that are not admins and not suspended, split into
 *   - searching: at least one active saved search, so JobPilot is looking for them; the figures below cover these.
 *   - not searching: no active saved search, so they cannot get matches at all (a setup problem, not a matching one).
 *
 * The median is the headline, not the average: a few users with very broad searches get hundreds of matches and
 * pull the average up, while the median is what a typical user sees. "Zero matches" is the number to act on.
 */
import type { DatabasePort } from '../../persistence/src/database-port.ts';

export interface MatchReport {
  generatedAt: string;
  days: number;
  /** Accounts that could use JobPilot (not admins, not suspended). */
  users: number;
  /** Of those, how many have no active saved search. */
  notSearching: number;
  /** Users with an active saved search: the figures below. */
  searching: number;
  total: number;
  median: number | null;
  average: number | null;
  /** 9 in 10 searching users got this many or fewer. */
  p90: number | null;
  zero: number;
  /** Share of searching users with zero matches. */
  zeroShare: number | null;
  /** How many searching users fall in each range. */
  distribution: Array<{ range: string; users: number }>;
}

const DAY = 86_400_000;
export const MATCH_RANGES: Array<[string, number, number]> = [['0', 0, 0], ['1–4', 1, 4], ['5–19', 5, 19], ['20–49', 20, 49], ['50+', 50, Infinity]];

/** Value at quantile q of sorted numbers (nearest rank). */
export function quantile(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

export function summarize(counts: number[]): Pick<MatchReport, 'total' | 'median' | 'average' | 'p90' | 'zero' | 'zeroShare' | 'distribution'> {
  const sorted = [...counts].sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  const zero = sorted.filter((value) => value === 0).length;
  // Median of an even count = mean of the two middle values, rounded to one decimal.
  const middle = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : sorted.length ? (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2 : null;
  return {
    total,
    median: middle,
    average: sorted.length ? Math.round((total / sorted.length) * 10) / 10 : null,
    p90: quantile(sorted, 0.9),
    zero,
    zeroShare: sorted.length ? Math.round((zero / sorted.length) * 1000) / 1000 : null,
    distribution: MATCH_RANGES.map(([range, low, high]) => ({ range, users: sorted.filter((value) => value >= low && value <= high).length })),
  };
}

export class MatchStatsService {
  private readonly database: DatabasePort;
  private readonly now: () => Date;
  constructor(database: DatabasePort, now: () => Date = () => new Date()) { this.database = database; this.now = now; }

  async report(days = 7): Promise<MatchReport> {
    if (!Number.isInteger(days) || days < 1 || days > 90) throw new RangeError('days must be 1-90.');
    const now = this.now();
    const since = new Date(now.getTime() - days * DAY).toISOString();
    const users = await this.database.query<{ id: string; searching: number }>(`SELECT u.id,
        CASE WHEN EXISTS (SELECT 1 FROM saved_searches s WHERE s.user_id = u.id AND s.active = 1) THEN 1 ELSE 0 END AS searching
      FROM users u WHERE u.role <> 'ADMIN' AND u.suspended_at IS NULL`);
    // Queued by a scoring pass: it carries the search that found it, or it moved past DISMISSED. (A search deleted
    // later sets saved_search_id to NULL; such a match still counts unless it was also dismissed.)
    const rows = await this.database.query<{ userId: string; count: number }>(`SELECT user_id AS "userId", COUNT(*) AS count FROM application_queue
      WHERE created_at >= $1 AND (saved_search_id IS NOT NULL OR status <> 'DISMISSED') GROUP BY user_id`, [since]);
    const perUser = new Map(rows.map((row) => [row.userId, Number(row.count)]));
    const searching = users.filter((user) => Number(user.searching) === 1);
    return {
      generatedAt: now.toISOString(),
      days,
      users: users.length,
      notSearching: users.length - searching.length,
      searching: searching.length,
      ...summarize(searching.map((user) => perUser.get(user.id) ?? 0)),
    };
  }
}

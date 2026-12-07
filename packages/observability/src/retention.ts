/**
 * Retention (docs/operations/monitoring.md#retention), computed from JobPilot's own database: no tracking
 * scripts, no third-party analytics. Only totals leave this module; never user ids or emails.
 *
 * "Active" on a day = the user did something there: signed in, started an application, ran a form fill, saved a
 * job or search, sent a search-chat message, or wrote a warm intro. Admin accounts are left out.
 *
 * Week-N retention for a signup cohort = share of its users active on days [7N, 7N+7) after their own signup.
 * Only cohorts old enough to have reached week N count toward it.
 */
import type { DatabasePort } from '../../persistence/src/database-port.ts';

export interface Cohort { week: string; users: number; retained: Array<number | null> }
export interface RetentionReport {
  generatedAt: string;
  active: { day: number; week: number; month: number; stickiness: number | null };
  signups: { week: number; month: number };
  totalUsers: number;
  cohorts: Cohort[];
  /** Average week-N retention over the cohorts that have reached week N, weighted by cohort size. */
  average: Array<number | null>;
}

// Each source: (user_id, timestamp). Columns are fixed text, never user input. user_activity_days is the main
// source (any signed-in request); the rest also count days from before it existed. Work the pipeline did on its
// own (auto-prepare, auto-fill) is not the user, so it is left out.
const ACTIVITY = [
  'SELECT user_id, day AS at FROM user_activity_days',
  'SELECT user_id, authenticated_at AS at FROM sessions',
  `SELECT user_id, created_at AS at FROM instant_apply_sessions WHERE id NOT IN
     (SELECT session_id FROM application_queue WHERE prepared_by = 'PIPELINE' AND session_id IS NOT NULL)`,
  `SELECT user_id, created_at AS at FROM prefill_rehearsals WHERE id NOT IN
     (SELECT prefill_id FROM application_queue WHERE prefill_id IS NOT NULL AND fill_requested_at IS NOT NULL)`,
  'SELECT user_id, saved_at AS at FROM saved_jobs',
  // created_at, not updated_at: the worker updates saved searches on every scoring pass, which is not the user.
  'SELECT user_id, created_at AS at FROM saved_searches',
  "SELECT user_id, created_at AS at FROM search_chat_messages WHERE role = 'USER'",
  'SELECT user_id, updated_at AS at FROM outreach_drafts',
];

/** Records that a user used JobPilot today: at most one database write per user per day per process. */
export class ActivityRecorder {
  private readonly database: DatabasePort;
  private readonly now: () => Date;
  private day = '';
  private seen = new Set<string>();
  constructor(database: DatabasePort, now: () => Date = () => new Date()) { this.database = database; this.now = now; }
  async touch(userId: string): Promise<void> {
    const day = this.now().toISOString().slice(0, 10);
    if (day !== this.day) { this.day = day; this.seen = new Set(); }
    if (this.seen.has(userId)) return;
    this.seen.add(userId);
    try {
      await this.database.execute('INSERT INTO user_activity_days (user_id, day) VALUES ($1, $2) ON CONFLICT DO NOTHING', [userId, day]);
    } catch { this.seen.delete(userId); /* never fail a request over analytics; retried on the next one */ }
  }
}

const DAY = 86_400_000;
const mondayOf = (date: Date) => {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day;
};
const ratio = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 1000 : null);

export class RetentionService {
  private readonly database: DatabasePort;
  private readonly now: () => Date;
  constructor(database: DatabasePort, now: () => Date = () => new Date()) { this.database = database; this.now = now; }

  async report(weeks = 8): Promise<RetentionReport> {
    if (!Number.isInteger(weeks) || weeks < 1 || weeks > 26) throw new RangeError('weeks must be 1-26.');
    const now = this.now();
    const firstCohort = new Date(mondayOf(now).getTime() - (weeks - 1) * 7 * DAY);
    const since = new Date(Math.min(firstCohort.getTime(), now.getTime() - 30 * DAY)).toISOString();
    const users = await this.database.query<{ id: string; createdAt: string }>(`SELECT id, created_at AS "createdAt" FROM users WHERE role <> 'ADMIN'`);
    const signedUp = new Map(users.map((user) => [user.id, Date.parse(user.createdAt)]));

    // One row per user per active day, since the earliest date any figure needs.
    const days = await this.database.query<{ userId: string; day: string }>(`SELECT DISTINCT user_id AS "userId", substr(at, 1, 10) AS day
      FROM (${ACTIVITY.join(' UNION ALL ')}) activity WHERE substr(at, 1, 10) >= $1 AND user_id IS NOT NULL`, [since.slice(0, 10)]);
    const activeDays = new Map<string, Set<number>>();
    for (const { userId, day } of days) {
      if (!signedUp.has(userId)) continue; // admins and deleted users
      const at = Date.parse(`${day}T00:00:00Z`);
      if (!Number.isFinite(at)) continue;
      if (!activeDays.has(userId)) activeDays.set(userId, new Set());
      activeDays.get(userId)!.add(at);
    }

    const today = Date.parse(now.toISOString().slice(0, 10) + 'T00:00:00Z');
    const activeWithin = (spanDays: number) => [...activeDays.values()].filter((set) => [...set].some((at) => at > today - spanDays * DAY)).length;
    const day = activeWithin(1), week = activeWithin(7), month = activeWithin(30);

    const cohorts: Cohort[] = [];
    const reached: number[] = Array(weeks).fill(0);
    const kept: number[] = Array(weeks).fill(0);
    for (let index = 0; index < weeks; index++) {
      const start = firstCohort.getTime() + index * 7 * DAY;
      const members = users.filter((user) => { const at = Date.parse(user.createdAt); return at >= start && at < start + 7 * DAY; });
      const retained: Array<number | null> = [];
      for (let n = 1; n < weeks; n++) {
        let eligible = 0, active = 0;
        for (const member of members) {
          const signup = Date.parse(member.createdAt.slice(0, 10) + 'T00:00:00Z');
          const from = signup + n * 7 * DAY;
          // Only weeks that are completely over (today is still in progress), so figures don't move during the day.
          if (from + 7 * DAY > today) continue;
          eligible++;
          if ([...(activeDays.get(member.id) ?? [])].some((at) => at >= from && at < from + 7 * DAY)) active++;
        }
        retained.push(eligible ? ratio(active, eligible) : null);
        reached[n] += eligible; kept[n] += active;
      }
      cohorts.push({ week: new Date(start).toISOString().slice(0, 10), users: members.length, retained });
    }

    const signups = (spanDays: number) => users.filter((user) => Date.parse(user.createdAt) > now.getTime() - spanDays * DAY).length;
    return {
      generatedAt: now.toISOString(),
      active: { day, week, month, stickiness: ratio(day, month) },
      signups: { week: signups(7), month: signups(30) },
      totalUsers: users.length,
      cohorts,
      average: reached.slice(1).map((count, index) => ratio(kept[index + 1], count)),
    };
  }
}

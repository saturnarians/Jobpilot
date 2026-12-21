/**
 * The daily email (docs/features/daily-digest.md): at most once a day, to a verified address, only when new matches or
 * filled forms are waiting. Counts only, never job or company names, so the email shows nothing a lock screen should not.
 */
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import type { EmailSender } from './email-sender.ts';

const DAY_MS = 24 * 60 * 60_000;

interface Due { userId: string; email: string; since: string; matches: number; forms: number }

export class DailyDigest {
  private readonly database: DatabasePort;
  private readonly sender: EmailSender;
  private readonly appOrigin: string;
  constructor(database: DatabasePort, sender: EmailSender, appOrigin: string) {
    this.database = database; this.sender = sender; this.appOrigin = appOrigin.replace(/\/$/, '');
  }

  /** Sends every digest that is due. A failed send is retried on the next sweep; returns how many were sent. */
  async sendDue(now = new Date(), limit = 100): Promise<{ sent: number; failed: number }> {
    const since = new Date(now.getTime() - DAY_MS).toISOString();
    // Only what arrived since the last email (or the last day), so a waiting job is announced once.
    const due = await this.database.query<Due>(`SELECT u.id AS "userId", u.email, COALESCE(d.last_sent_at, $1) AS since,
        (SELECT COUNT(*) FROM application_queue q WHERE q.user_id = u.id AND q.status IN ('QUEUED','READY') AND q.created_at > COALESCE(d.last_sent_at, $1)) AS matches,
        (SELECT COUNT(*) FROM prefill_rehearsals p WHERE p.user_id = u.id AND p.status IN ('READY_FOR_REVIEW','NEEDS_USER_INPUT') AND p.updated_at > COALESCE(d.last_sent_at, $1)) AS forms
      FROM users u LEFT JOIN daily_digests d ON d.user_id = u.id
      WHERE u.email_verified_at IS NOT NULL AND u.suspended_at IS NULL AND COALESCE(d.enabled, 1) = 1 AND (d.last_sent_at IS NULL OR d.last_sent_at <= $1)
      ORDER BY u.id LIMIT $2`, [since, limit]);
    let sent = 0, failed = 0;
    for (const user of due) {
      const [matches, forms] = [Number(user.matches), Number(user.forms)];
      if (!matches && !forms) continue;
      try {
        await this.sender.send({ template: 'jobpilot-daily-digest', to: user.email, link: `${this.appOrigin}/queue`, settingsLink: `${this.appOrigin}/automation`, matches, forms },
          `digest:${user.userId}:${now.toISOString().slice(0, 10)}`);
      } catch { failed++; continue; }
      await this.database.execute(`INSERT INTO daily_digests(user_id, last_sent_at) VALUES($1, $2)
        ON CONFLICT(user_id) DO UPDATE SET last_sent_at = excluded.last_sent_at`, [user.userId, now.toISOString()]);
      sent++;
    }
    return { sent, failed };
  }
}

/** Whether this user gets the daily email (no row: yes). */
export async function digestEnabled(database: DatabasePort, userId: string): Promise<boolean> {
  const row = await database.queryOne<{ enabled: number }>('SELECT enabled FROM daily_digests WHERE user_id = $1', [userId]);
  return row ? Number(row.enabled) === 1 : true;
}

export async function setDigestEnabled(database: DatabasePort, userId: string, enabled: boolean): Promise<boolean> {
  await database.execute(`INSERT INTO daily_digests(user_id, enabled) VALUES($1, $2)
    ON CONFLICT(user_id) DO UPDATE SET enabled = excluded.enabled`, [userId, enabled ? 1 : 0]);
  return enabled;
}

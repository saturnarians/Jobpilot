/**
 * Durable inbox for Telegram updates. The webhook (or long polling in development) only stores each update; the worker
 * handles them. Telegram retries a webhook until it gets a 200, and update_id is the primary key, so a retried update is
 * stored once and handled once. Handled rows are deleted after a day, so message text is not kept.
 */
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import type { TelegramUpdate } from './telegram-api.ts';

const MAX_ATTEMPTS = 5;
const MAX_PAYLOAD_BYTES = 64_000;
const KEEP_HANDLED_MS = 24 * 60 * 60_000;

export class TelegramInbox {
  private readonly database: DatabasePort;
  private readonly now: () => Date;
  constructor(database: DatabasePort, options: { now?: () => Date } = {}) { this.database = database; this.now = options.now ?? (() => new Date()); }

  /** Stores one update. Returns false for a duplicate or a payload that is not a Telegram update. */
  async store(update: unknown): Promise<boolean> {
    if (!isUpdate(update)) return false;
    const payload = JSON.stringify(update);
    if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) return false;
    const result = await this.database.execute('INSERT INTO telegram_updates(update_id,payload_json,received_at) VALUES($1,$2,$3) ON CONFLICT(update_id) DO NOTHING',
      [update.update_id, payload, this.now().toISOString()]);
    return result.changes > 0;
  }

  /** Highest stored update id, so long polling resumes after a restart without asking Telegram for old updates. */
  async lastUpdateId(): Promise<number> {
    const row = await this.database.queryOne<{ id: number | null }>('SELECT MAX(update_id) AS id FROM telegram_updates');
    return Number(row?.id ?? 0);
  }

  /**
   * Handles waiting updates in order. A failing update is retried on later passes and dropped after 5 attempts, so one
   * bad update cannot block the chat. Each update is claimed with a conditional UPDATE, so two workers never both run it.
   */
  async processPending(handle: (update: TelegramUpdate) => Promise<void>, limit = 50): Promise<{ handled: number; failed: number }> {
    const rows = await this.database.query<{ updateId: number; payload: string; attempts: number }>(`SELECT update_id AS "updateId",payload_json AS payload,attempts
      FROM telegram_updates WHERE processed_at IS NULL ORDER BY update_id LIMIT $1`, [Math.max(1, Math.min(200, limit))]);
    let handled = 0;
    let failed = 0;
    for (const row of rows) {
      const claimed = await this.database.execute('UPDATE telegram_updates SET attempts=attempts+1 WHERE update_id=$1 AND processed_at IS NULL AND attempts=$2',
        [row.updateId, row.attempts]);
      if (!claimed.changes) continue;
      try {
        await handle(JSON.parse(row.payload) as TelegramUpdate);
        handled += 1;
        await this.markHandled(row.updateId);
      } catch (error) {
        failed += 1;
        if (Number(row.attempts) + 1 >= MAX_ATTEMPTS) await this.markHandled(row.updateId);
        // Telegram rate limits apply to the whole bot: stop this pass and let the next one continue in order.
        if (error && typeof error === 'object' && 'retryAfter' in error && (error as { retryAfter: unknown }).retryAfter) break;
      }
    }
    return { handled, failed };
  }

  /** Deletes handled updates older than a day (message text is not kept). */
  async purge(): Promise<number> {
    const cutoff = new Date(this.now().getTime() - KEEP_HANDLED_MS).toISOString();
    return (await this.database.execute('DELETE FROM telegram_updates WHERE processed_at IS NOT NULL AND processed_at<$1', [cutoff])).changes;
  }

  private async markHandled(updateId: number): Promise<void> {
    // The payload is no longer needed once handled; only the id stays, for duplicate detection.
    await this.database.execute(`UPDATE telegram_updates SET processed_at=$1,payload_json='{}' WHERE update_id=$2`, [this.now().toISOString(), updateId]);
  }
}

function isUpdate(value: unknown): value is TelegramUpdate {
  if (!value || typeof value !== 'object') return false;
  const id = (value as { update_id?: unknown }).update_id;
  return typeof id === 'number' && Number.isSafeInteger(id) && id >= 0;
}

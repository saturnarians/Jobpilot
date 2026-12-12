/**
 * Links a Telegram chat to a JobPilot account. The user creates a one-time code while signed in to JobPilot (/account),
 * then opens t.me/<bot>?start=<code> or sends "/link <code>" to the bot. Only the code's hash is stored, codes expire
 * after 10 minutes and work once, and only private chats can be linked (a group would show everyone the reviews).
 */
import { createHash, randomInt } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';

export const LINK_CODE_TTL_MS = 10 * 60_000;
const MAX_OPEN_CODES = 5;
// No 0/O, 1/I/L: the code may be typed by hand.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 10;

export class TelegramLinkError extends Error {
  readonly code: 'INVALID_CODE' | 'NOT_PRIVATE' | 'RATE_LIMITED' | 'NOT_LINKED';
  constructor(message: string, code: TelegramLinkError['code']) { super(message); this.code = code; this.name = 'TelegramLinkError'; }
}

export interface TelegramLink { chatId: string; userId: string; tenantId: string; telegramUserId: string; sendScreenshots: boolean; linkedAt: string }
const LINK_COLUMNS = `chat_id AS "chatId",user_id AS "userId",tenant_id AS "tenantId",telegram_user_id AS "telegramUserId",send_screenshots AS "sendScreenshots",linked_at AS "linkedAt"`;
type LinkRow = Omit<TelegramLink, 'sendScreenshots'> & { sendScreenshots: number | boolean };
const toLink = (row: LinkRow): TelegramLink => ({ ...row, sendScreenshots: Boolean(row.sendScreenshots) });

const hashCode = (code: string) => createHash('sha256').update(`telegram-link:${code}`).digest('hex');
export function normalizeLinkCode(value: string): string { return value.trim().toUpperCase().replace(/[\s-]/g, ''); }

export class TelegramLinkService {
  private readonly database: DatabasePort;
  private readonly now: () => Date;
  constructor(database: DatabasePort, options: { now?: () => Date } = {}) { this.database = database; this.now = options.now ?? (() => new Date()); }

  /** A new one-time code for the signed-in user. At most 5 open codes at once. */
  async createCode(userId: string, tenantId: string): Promise<{ code: string; expiresAt: string }> {
    const now = this.now();
    const nowIso = now.toISOString();
    const code = Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    const expiresAt = new Date(now.getTime() + LINK_CODE_TTL_MS).toISOString();
    await this.database.transaction(async (tx) => {
      await tx.execute('DELETE FROM telegram_link_codes WHERE user_id=$1 AND tenant_id=$2 AND (expires_at<=$3 OR used_at IS NOT NULL)', [userId, tenantId, nowIso]);
      const open = await tx.queryOne<{ count: number }>('SELECT COUNT(*) AS count FROM telegram_link_codes WHERE user_id=$1 AND tenant_id=$2', [userId, tenantId]);
      if (Number(open?.count ?? 0) >= MAX_OPEN_CODES) throw new TelegramLinkError('Too many open link codes. Wait 10 minutes and try again.', 'RATE_LIMITED');
      await tx.execute('INSERT INTO telegram_link_codes(code_hash,user_id,tenant_id,expires_at,created_at) VALUES($1,$2,$3,$4,$5)', [hashCode(code), userId, tenantId, expiresAt, nowIso]);
    });
    return { code, expiresAt };
  }

  /**
   * Uses a code to link this chat. A chat links to one account and an account to one chat: linking again moves the
   * account to the new chat and replaces whatever account the chat had.
   */
  async link(input: { chatId: string; chatType: string; telegramUserId: string; code: string }): Promise<TelegramLink> {
    if (input.chatType !== 'private') throw new TelegramLinkError('Link JobPilot in a private chat with the bot, not in a group.', 'NOT_PRIVATE');
    const code = normalizeLinkCode(input.code);
    if (code.length !== CODE_LENGTH || [...code].some((char) => !ALPHABET.includes(char))) throw new TelegramLinkError('That link code is not valid. Create a new one in JobPilot.', 'INVALID_CODE');
    const nowIso = this.now().toISOString();
    return this.database.transaction(async (tx) => {
      const owner = await tx.queryOne<{ userId: string; tenantId: string }>(`SELECT user_id AS "userId",tenant_id AS "tenantId" FROM telegram_link_codes
        WHERE code_hash=$1 AND used_at IS NULL AND expires_at>$2`, [hashCode(code), nowIso]);
      if (!owner) throw new TelegramLinkError('That link code is not valid or has expired. Create a new one in JobPilot.', 'INVALID_CODE');
      await tx.execute('UPDATE telegram_link_codes SET used_at=$1 WHERE code_hash=$2', [nowIso, hashCode(code)]);
      await tx.execute('DELETE FROM telegram_links WHERE chat_id=$1 OR (user_id=$2 AND tenant_id=$3)', [input.chatId, owner.userId, owner.tenantId]);
      await tx.execute(`INSERT INTO telegram_links(chat_id,user_id,tenant_id,telegram_user_id,send_screenshots,linked_at) VALUES($1,$2,$3,$4,1,$5)`,
        [input.chatId, owner.userId, owner.tenantId, input.telegramUserId, nowIso]);
      return toLink((await tx.queryOne<LinkRow>(`SELECT ${LINK_COLUMNS} FROM telegram_links WHERE chat_id=$1`, [input.chatId]))!);
    });
  }

  /**
   * The account a chat belongs to. The sender must be the Telegram user who linked it: a private chat has one user,
   * so this only fails if Telegram ever reuses a chat id, and then it fails closed.
   */
  async forChat(chatId: string, telegramUserId: string): Promise<TelegramLink | null> {
    const row = await this.database.queryOne<LinkRow & { suspendedAt: string | null }>(`SELECT l.chat_id AS "chatId",l.user_id AS "userId",l.tenant_id AS "tenantId",
      l.telegram_user_id AS "telegramUserId",l.send_screenshots AS "sendScreenshots",l.linked_at AS "linkedAt",u.suspended_at AS "suspendedAt"
      FROM telegram_links l JOIN users u ON u.id=l.user_id AND u.tenant_id=l.tenant_id WHERE l.chat_id=$1`, [chatId]);
    if (!row || row.telegramUserId !== telegramUserId || row.suspendedAt) return null;
    const { suspendedAt: _s, ...link } = row;
    return toLink(link);
  }

  /** The chat linked to an account, for notifications. */
  async forUser(userId: string, tenantId: string): Promise<TelegramLink | null> {
    const row = await this.database.queryOne<LinkRow>(`SELECT ${LINK_COLUMNS} FROM telegram_links WHERE user_id=$1 AND tenant_id=$2`, [userId, tenantId]);
    return row ? toLink(row) : null;
  }

  async unlinkChat(chatId: string): Promise<boolean> {
    return (await this.database.execute('DELETE FROM telegram_links WHERE chat_id=$1', [chatId])).changes > 0;
  }

  async unlinkUser(userId: string, tenantId: string): Promise<boolean> {
    return (await this.database.execute('DELETE FROM telegram_links WHERE user_id=$1 AND tenant_id=$2', [userId, tenantId])).changes > 0;
  }

  async setScreenshots(chatId: string, on: boolean): Promise<void> {
    await this.database.execute('UPDATE telegram_links SET send_screenshots=$1 WHERE chat_id=$2', [on ? 1 : 0, chatId]);
  }
}

/**
 * The few Telegram Bot API methods JobPilot uses, over fetch (https://core.telegram.org/bots/api).
 *
 * Why not grammY or Telegraf: both are good (MIT) frameworks, but JobPilot needs seven methods, a webhook it already
 * serves with node:http, and a durable inbox in its own database (ADR-0002). A thin port keeps the dependency list and
 * the audit surface small, and lets tests use a fake. If the bot grows menus, conversations or payments, move to grammY.
 *
 * The bot token is part of every request URL, so errors from here never include the URL or the raw response.
 */

export interface InlineButton { text: string; callbackData?: string; url?: string }
export type Keyboard = InlineButton[][];

export interface TelegramUser { id: number; is_bot?: boolean; username?: string; first_name?: string }
export interface TelegramChat { id: number; type: 'private' | 'group' | 'supergroup' | 'channel' }
export interface TelegramMessage { message_id: number; chat: TelegramChat; from?: TelegramUser; text?: string; date: number }
export interface TelegramCallbackQuery { id: string; from: TelegramUser; message?: TelegramMessage; data?: string }
export interface TelegramUpdate { update_id: number; message?: TelegramMessage; callback_query?: TelegramCallbackQuery }

export class TelegramApiError extends Error {
  /** Telegram's error_code (400, 403 when the user blocked the bot, 429 when rate limited…), or 0 for network errors. */
  readonly status: number;
  /** Seconds to wait before retrying, from a 429 answer. */
  readonly retryAfter: number | null;
  constructor(method: string, status: number, description: string, retryAfter: number | null) {
    super(`Telegram ${method} failed (${status}): ${description.slice(0, 200)}`);
    this.name = 'TelegramApiError'; this.status = status; this.retryAfter = retryAfter;
  }
}

/** Port used by the bot and the notifier; the real client below and fakes in tests implement it. */
export interface TelegramPort {
  sendMessage(chatId: string, text: string, keyboard?: Keyboard): Promise<{ messageId: number }>;
  /** Sent as a file: Telegram shrinks photos until a long form is unreadable, and refuses very tall ones. */
  sendPhoto(chatId: string, png: Uint8Array, caption: string, keyboard?: Keyboard): Promise<{ messageId: number }>;
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
  removeKeyboard(chatId: string, messageId: number): Promise<void>;
}

export const MAX_TEXT = 4096;
export const MAX_CAPTION = 1024;
const TIMEOUT_MS = 15_000;

export class TelegramBotApi implements TelegramPort {
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;

  constructor(token: string, options: { fetchImpl?: typeof fetch; baseUrl?: string } = {}) {
    if (!/^\d{5,16}:[A-Za-z0-9_-]{30,64}$/.test(token)) throw new Error('JOBPILOT_TELEGRAM_BOT_TOKEN does not look like a bot token from @BotFather.');
    this.token = token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.baseUrl = (options.baseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
  }

  async sendMessage(chatId: string, text: string, keyboard?: Keyboard): Promise<{ messageId: number }> {
    // Plain text on purpose (no parse_mode): job titles and page text are untrusted and would need escaping otherwise.
    const result = await this.call<{ message_id: number }>('sendMessage', { chat_id: chatId, text: clip(text, MAX_TEXT),
      link_preview_options: { is_disabled: true }, ...(keyboard ? { reply_markup: markup(keyboard) } : {}) });
    return { messageId: result.message_id };
  }

  async sendPhoto(chatId: string, png: Uint8Array, caption: string, keyboard?: Keyboard): Promise<{ messageId: number }> {
    const form = new FormData();
    form.set('chat_id', chatId);
    form.set('caption', clip(caption, MAX_CAPTION));
    if (keyboard) form.set('reply_markup', JSON.stringify(markup(keyboard)));
    form.set('document', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'filled-form.png');
    const result = await this.call<{ message_id: number }>('sendDocument', form);
    return { messageId: result.message_id };
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    await this.call('answerCallbackQuery', { callback_query_id: callbackQueryId, ...(text ? { text: clip(text, 200) } : {}) });
  }

  async removeKeyboard(chatId: string, messageId: number): Promise<void> {
    await this.call('editMessageReplyMarkup', { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } });
  }

  /** Long polling for local development (no public URL needed). Returns [] on timeout. */
  async getUpdates(offset: number, timeoutSeconds = 25, signal?: AbortSignal): Promise<TelegramUpdate[]> {
    return this.call<TelegramUpdate[]>('getUpdates', { offset, timeout: timeoutSeconds, allowed_updates: ['message', 'callback_query'] },
      (timeoutSeconds + 10) * 1000, signal);
  }

  async setWebhook(url: string, secretToken: string): Promise<void> {
    await this.call('setWebhook', { url, secret_token: secretToken, allowed_updates: ['message', 'callback_query'], drop_pending_updates: false, max_connections: 10 });
  }

  async deleteWebhook(): Promise<void> { await this.call('deleteWebhook', { drop_pending_updates: false }); }

  async getMe(): Promise<{ id: number; username: string }> { return this.call('getMe', {}); }

  async getWebhookInfo(): Promise<{ url: string; pending_update_count: number; last_error_message?: string }> { return this.call('getWebhookInfo', {}); }

  private async call<T>(method: string, body: Record<string, unknown> | FormData, timeoutMs = TIMEOUT_MS, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/bot${this.token}/${method}`, {
        method: 'POST',
        ...(body instanceof FormData ? { body } : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        redirect: 'error',
      });
    } catch (error) {
      throw new TelegramApiError(method, 0, error instanceof Error ? error.name : 'network error', null);
    }
    let payload: { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } };
    try { payload = await response.json() as typeof payload; } catch { throw new TelegramApiError(method, response.status, 'invalid response', null); }
    if (!payload.ok) throw new TelegramApiError(method, payload.error_code ?? response.status, payload.description ?? 'error', payload.parameters?.retry_after ?? null);
    return payload.result as T;
  }
}

function markup(keyboard: Keyboard) {
  return { inline_keyboard: keyboard.map((row) => row.map((button) => button.url
    ? { text: button.text, url: button.url }
    : { text: button.text, callback_data: button.callbackData ?? '' })) };
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

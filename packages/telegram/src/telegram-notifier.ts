/**
 * Sends each Telegram request's new state to its chat: the review card (with the screenshot when the user allows it),
 * "needs you", email drafts and submit outcomes. Delivery is at least once: a message is marked sent after Telegram
 * accepts it, so a crash in between can repeat one message but never lose one.
 */
import type { RemoteApplyService, RemoteApplyView } from '../../remote-apply/src/remote-apply-service.ts';
import { MAX_CAPTION, TelegramApiError, type TelegramPort } from './telegram-api.ts';
import type { TelegramLinkService } from './telegram-link-service.ts';
import { renderCard } from './telegram-bot.ts';

export class TelegramNotifier {
  private readonly api: TelegramPort;
  private readonly links: TelegramLinkService;
  private readonly appOrigin: string;
  private readonly remoteApply: Pick<RemoteApplyService, 'pendingNotifications' | 'markNotified' | 'view' | 'screenshot'>;
  constructor(deps: { api: TelegramPort; links: TelegramLinkService; remoteApply: TelegramNotifier['remoteApply']; appOrigin: string }) {
    this.api = deps.api; this.links = deps.links; this.remoteApply = deps.remoteApply; this.appOrigin = deps.appOrigin;
  }

  /** Delivers waiting notifications. Stops early when Telegram asks the bot to slow down. Returns how many were sent. */
  async deliverPending(limit = 20): Promise<number> {
    let sent = 0;
    for (const pending of await this.remoteApply.pendingNotifications('telegram', limit)) {
      const link = await this.links.forUser(pending.userId, pending.tenantId);
      // Unlinked, or linked to another chat since: the old chat must not receive this account's applications.
      if (!link || link.chatId !== pending.chatId) { await this.remoteApply.markNotified(pending.id, pending.state); continue; }
      const view = await this.remoteApply.view(pending.userId, pending.tenantId, pending.id);
      if (!view) continue;
      try {
        const screenshot = link.sendScreenshots && view.hasScreenshot && ['REVIEW', 'NEEDS_YOU', 'SUBMITTED', 'SUBMISSION_UNKNOWN'].includes(view.state)
          ? await this.remoteApply.screenshot(pending.userId, pending.tenantId, pending.id) : null;
        await this.deliver(link.chatId, view, screenshot);
        sent += 1;
        await this.remoteApply.markNotified(pending.id, pending.state);
      } catch (error) {
        if (!(error instanceof TelegramApiError)) throw error;
        if (error.retryAfter || error.status === 0 || error.status >= 500) break; // try again on the next pass
        // 403 (bot blocked) or 400 (message rejected): retrying cannot help; drop this one and continue.
        await this.remoteApply.markNotified(pending.id, pending.state);
      }
    }
    return sent;
  }

  /** The card with its picture. When Telegram refuses the picture, the card goes without it and without Submit. */
  private async deliver(chatId: string, view: RemoteApplyView, screenshot: Uint8Array | null): Promise<void> {
    const card = (pictured: boolean) => { const { text, keyboard } = renderCard(view, { pictured, appOrigin: this.appOrigin }); return [text, keyboard.length ? keyboard : undefined] as const; };
    if (screenshot) {
      const [text, buttons] = card(true);
      const fits = text.length <= MAX_CAPTION;
      try {
        await this.api.sendPhoto(chatId, screenshot, fits ? text : 'The filled form', fits ? buttons : undefined);
        if (!fits) await this.api.sendMessage(chatId, text, buttons);
        return;
      } catch (error) { if (!(error instanceof TelegramApiError) || error.status !== 400) throw error; }
    }
    await this.api.sendMessage(chatId, ...card(false));
  }
}

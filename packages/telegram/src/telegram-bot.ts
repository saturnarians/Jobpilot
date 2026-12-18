/**
 * The JobPilot Telegram bot (docs/features/remote-apply.md): link a chat, send job links, review filled forms, approve
 * submits. Everything here is a thin layer over RemoteApplyService; the safety gates live there and in the prefill
 * service, never in chat code.
 *
 * Messages are plain text (no Markdown), so job titles and page text cannot inject formatting or links.
 */
import { RemoteApplyError, type RemoteApplyService, type RemoteApplyView } from '../../remote-apply/src/remote-apply-service.ts';
import { MAX_TEXT, TelegramApiError, type Keyboard, type TelegramCallbackQuery, type TelegramMessage, type TelegramPort, type TelegramUpdate } from './telegram-api.ts';
import { TelegramLinkError, type TelegramLink, type TelegramLinkService } from './telegram-link-service.ts';

const MAX_LINKS_PER_MESSAGE = 3;
const URL_IN_TEXT = /https?:\/\/[^\s<>"']+/gi;
const ID = /^[0-9a-f-]{36}$/i;

export interface TelegramBotDependencies {
  api: TelegramPort;
  links: TelegramLinkService;
  remoteApply: Pick<RemoteApplyService, 'create' | 'approve' | 'skip' | 'list' | 'view'>;
  /** Where users create a link code (the /account/connections page). */
  appOrigin: string;
}

export class TelegramBot {
  private readonly deps: TelegramBotDependencies;
  constructor(deps: TelegramBotDependencies) { this.deps = deps; }

  async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (update.callback_query) return this.handleCallback(update.callback_query);
    if (update.message?.text) return this.handleMessage(update.message);
  }

  private async handleMessage(message: TelegramMessage): Promise<void> {
    const chatId = String(message.chat.id);
    const text = (message.text ?? '').trim();
    const [rawCommand = '', ...args] = text.split(/\s+/);
    const command = rawCommand.startsWith('/') ? rawCommand.slice(1).replace(/@.*$/, '').toLowerCase() : '';
    if (message.chat.type !== 'private') {
      // Reviews show personal details, so JobPilot only works in a private chat. Other group messages are ignored.
      if (command === 'start' || command === 'link') await this.say(chatId, 'JobPilot works only in a private chat with the bot. Open the bot and send /start there.');
      return;
    }
    const fromId = message.from ? String(message.from.id) : '';
    if (command === 'start' && args[0]) return this.link(message, args[0]);
    if (command === 'link') return args[0] ? this.link(message, args[0]) : this.say(chatId, `Create a link code in JobPilot (${this.accountUrl()}), then send: /link YOURCODE`);
    if (command === 'help' || command === 'start') return this.say(chatId, helpText(this.accountUrl()));

    const link = fromId ? await this.deps.links.forChat(chatId, fromId) : null;
    if (!link) return this.say(chatId, `This chat is not linked to a JobPilot account yet. Create a link code at ${this.accountUrl()}, then send: /link YOURCODE`);
    switch (command) {
      case 'unlink':
        await this.deps.links.unlinkChat(chatId);
        return this.say(chatId, 'Unlinked. JobPilot will not send anything to this chat. Link again any time from your JobPilot account.');
      case 'status': return this.status(link);
      case 'screenshots': {
        const on = args[0]?.toLowerCase();
        if (on !== 'on' && on !== 'off') return this.say(chatId, `Screenshots are ${link.sendScreenshots ? 'on' : 'off'}. Send /screenshots off or /screenshots on.`);
        await this.deps.links.setScreenshots(chatId, on === 'on');
        return this.say(chatId, on === 'on'
          ? 'Screenshots on. Reviews include a picture of the filled form; it shows your details to Telegram\'s servers.'
          : 'Screenshots off. Reviews link to JobPilot instead, where you see the filled form and submit it.');
      }
      case '': break;
      default: return this.say(chatId, helpText(this.accountUrl()));
    }

    const urls = [...new Set(text.match(URL_IN_TEXT) ?? [])];
    if (!urls.length) return this.say(chatId, 'Send me a job link (Greenhouse, Lever, Ashby, Workable or another public application form) and I will fill it for your review.');
    if (urls.length > MAX_LINKS_PER_MESSAGE) await this.say(chatId, `I take up to ${MAX_LINKS_PER_MESSAGE} links per message; I am starting with the first ${MAX_LINKS_PER_MESSAGE}.`);
    for (const url of urls.slice(0, MAX_LINKS_PER_MESSAGE)) {
      try {
        const { request, created } = await this.deps.remoteApply.create(link.userId, link.tenantId, { channel: 'telegram', chatId, url });
        await this.say(chatId, created
          ? `Got it. Reading the job and filling the form now. I will send it to you for review; nothing is submitted without your OK.\n${shortUrl(request.sourceUrl)}`
          : `Already working on this one (${describeState(request.state)}).\n${shortUrl(request.sourceUrl)}`);
      } catch (error) {
        if (!(error instanceof RemoteApplyError)) throw error;
        await this.say(chatId, `${error.message}\n${shortUrl(url)}`);
        if (error.code === 'RATE_LIMITED') break;
      }
    }
  }

  private async link(message: TelegramMessage, code: string): Promise<void> {
    const chatId = String(message.chat.id);
    try {
      await this.deps.links.link({ chatId, chatType: message.chat.type, telegramUserId: message.from ? String(message.from.id) : '', code });
      await this.say(chatId, [
        'Linked to your JobPilot account.',
        '',
        'How it works: send a job link. JobPilot reads the job and fills the application form with your confirmed facts and CV on its own server, then sends the result here for review. Sending a link is your OK to fill that form; nothing is submitted until you tap Submit on the review, and only if the form still matches what you saw.',
        '',
        'Reviews include a screenshot of the filled form, which shows your details to Telegram\'s servers. Send /screenshots off to review and submit in JobPilot instead.',
        '',
        'Commands: /status, /screenshots on|off, /unlink, /help',
      ].join('\n'));
    } catch (error) {
      if (!(error instanceof TelegramLinkError)) throw error;
      await this.say(chatId, error.message);
    }
  }

  private async status(link: TelegramLink): Promise<void> {
    const requests = await this.deps.remoteApply.list(link.userId, link.tenantId, 5);
    if (!requests.length) return this.say(link.chatId, 'No applications from Telegram yet. Send a job link to start.');
    const lines = requests.map((request) => `• ${describeState(request.state)}: ${shortUrl(request.sourceUrl)}`);
    await this.say(link.chatId, ['Your latest applications:', ...lines].join('\n'));
  }

  private async handleCallback(query: TelegramCallbackQuery): Promise<void> {
    const chatId = query.message ? String(query.message.chat.id) : '';
    const [action, id] = (query.data ?? '').split(':');
    const link = chatId ? await this.deps.links.forChat(chatId, String(query.from.id)) : null;
    if (!link || !id || !ID.test(id) || (action !== 'a' && action !== 'x')) {
      return this.answer(query.id, link ? 'That button no longer works.' : 'Link this chat to JobPilot first.');
    }
    try {
      if (action === 'a') {
        await this.deps.remoteApply.approve(link.userId, link.tenantId, id);
        await this.answer(query.id, 'Submitting…');
        await this.dropButtons(chatId, query.message?.message_id);
        await this.say(chatId, 'Submitting. JobPilot fills the form once more and submits only if it matches what you reviewed. I will confirm here.');
      } else {
        await this.deps.remoteApply.skip(link.userId, link.tenantId, id);
        await this.answer(query.id, 'Skipped');
        await this.dropButtons(chatId, query.message?.message_id);
      }
    } catch (error) {
      if (!(error instanceof RemoteApplyError)) throw error;
      await this.answer(query.id, error.message);
      if (error.message.length > 180) await this.say(chatId, error.message);
    }
  }

  /** Answering a button tap only stops its spinner; Telegram refuses answers to old taps, which must not re-run the tap. */
  private async answer(callbackQueryId: string, text?: string): Promise<void> {
    await this.deps.api.answerCallbackQuery(callbackQueryId, text).catch((error: unknown) => {
      if (!(error instanceof TelegramApiError) || error.status !== 400) throw error;
    });
  }

  private async dropButtons(chatId: string, messageId: number | undefined): Promise<void> {
    if (!messageId) return;
    // Old cards keep working safely (the request state decides), so a failed edit is only cosmetic.
    await this.deps.api.removeKeyboard(chatId, messageId).catch(() => undefined);
  }

  private async say(chatId: string, text: string, keyboard?: Keyboard): Promise<void> {
    try { await this.deps.api.sendMessage(chatId, text, keyboard); }
    catch (error) {
      // 403: the user blocked the bot or deleted the chat; nothing to deliver.
      if (error instanceof TelegramApiError && error.status === 403) return;
      throw error;
    }
  }

  private accountUrl(): string { return `${this.deps.appOrigin.replace(/\/+$/, '')}/account/connections`; }
}

/**
 * The message (and buttons) for one request's current state. Exported for the notifier and tests. `pictured`: the filled
 * form is sent with it. Submit is offered only when this chat shows everything that would be sent; otherwise the card
 * links to JobPilot, where the user can see it all.
 */
export function renderCard(view: RemoteApplyView, options: { pictured: boolean; appOrigin: string }): { text: string; keyboard: Keyboard } {
  const inJobPilot = view.sessionId ? `${options.appOrigin.replace(/\/+$/, '')}/instant-apply/sessions/${view.sessionId}` : '';
  const title = view.job ? `${view.job.title} at ${view.job.company}` : shortUrl(view.sourceUrl);
  const openForm: Keyboard = view.formUrl ? [[{ text: '🌐 Open the form', url: view.formUrl }]] : [[{ text: '🌐 Open the posting', url: view.sourceUrl }]];
  const fill = view.fill;
  const filledLine = fill ? `Filled ${fill.filled} of ${fill.total} fields; ${fill.verified} checked after filling.` : '';
  const needs = fill?.needsYou.length ? `Needs your answer: ${fill.needsYou.join('; ')}` : '';
  switch (view.state) {
    case 'REVIEW': {
      const lines = [`📝 Ready for review: ${title}`, filledLine, view.message ?? ''];
      const answers: string[] = [];
      if (view.aiAnswers.length) {
        answers.push('', `✍️ JobPilot wrote ${view.aiAnswers.length === 1 ? 'this answer' : 'these answers'} from your facts. Read before you submit:`);
        for (const item of view.aiAnswers) answers.push(`Q: ${item.question}`, `A: ${item.answer}`, '');
      }
      if (view.canApprove) {
        const full = join([...lines, ...answers, '', view.aiAnswers.length
          ? 'Submit sends exactly this, including the answers above. To change anything, open the form and submit it there yourself.'
          : 'Check every field. Submit sends exactly this; to change anything, open the form and submit it there yourself.']);
        if (!options.pictured || full.length > MAX_TEXT) {
          lines.push('', `See the filled form and submit it in JobPilot: ${inJobPilot}`);
          return { text: join(lines), keyboard: [...openForm, [{ text: '❌ Skip', callbackData: `x:${view.id}` }]] };
        }
        return { text: full, keyboard: [[{ text: '✅ Submit', callbackData: `a:${view.id}` }, { text: '❌ Skip', callbackData: `x:${view.id}` }], ...openForm] };
      }
      lines.push(...answers, '', view.approveBlockedReason ?? 'Open the form to submit it yourself.');
      return { text: join(lines), keyboard: [...openForm, [{ text: '❌ Skip', callbackData: `x:${view.id}` }]] };
    }
    case 'NEEDS_YOU':
      return { text: join([`✋ Needs you: ${title}`, view.message ?? '', filledLine, needs]), keyboard: openForm };
    case 'EMAIL_APPLY':
      return {
        text: join([`✉️ Apply by email: ${title}`, view.message ?? '', view.email ? `To: ${view.email.to}\nSubject: ${view.email.subject}` : '']),
        keyboard: view.email ? [[{ text: '✉️ Open draft in Gmail', url: view.email.gmailUrl }], [{ text: '🌐 Open the posting', url: view.sourceUrl }]] : openForm,
      };
    case 'SUBMITTED':
      return { text: join([`✅ Submitted: ${title}`, view.message ?? '']), keyboard: [] };
    case 'SUBMISSION_UNKNOWN':
      return { text: join([`⚠️ Not confirmed: ${title}`, view.message ?? 'Check your email or the portal before applying again.']), keyboard: openForm };
    case 'FAILED':
      return { text: join([`❌ Could not fill: ${title}`, view.message ?? 'Nothing was submitted.', inJobPilot]), keyboard: [] };
    default:
      return { text: join([`${describeState(view.state)}: ${title}`]), keyboard: [] };
  }
}

export function describeState(state: string): string {
  return ({ RECEIVED: 'Received', EXTRACTING: 'Reading the job', FILLING: 'Filling the form', REVIEW: 'Waiting for your review', SUBMITTING: 'Submitting',
    SUBMITTED: 'Submitted', SUBMISSION_UNKNOWN: 'Not confirmed', NEEDS_YOU: 'Needs you', EMAIL_APPLY: 'Apply by email', SKIPPED: 'Skipped', FAILED: 'Failed' } as Record<string, string>)[state] ?? state;
}

function helpText(accountUrl: string): string {
  return [
    'JobPilot fills job applications for you to review.',
    '',
    `1. Link this chat: create a code at ${accountUrl}, then send /link YOURCODE`,
    '2. Send a job link. I fill the form and send it back for review.',
    '3. Tap Submit to send exactly what you reviewed, or open the form to change it.',
    '',
    'Commands: /status, /screenshots on|off, /unlink, /help',
  ].join('\n');
}

function shortUrl(url: string): string {
  try { const parsed = new URL(url); return `${parsed.hostname}${parsed.pathname}`.slice(0, 120); } catch { return url.slice(0, 120); }
}

const join = (lines: string[]) => lines.filter((line, index, all) => line !== '' || (index > 0 && all[index - 1] !== '')).join('\n').trim();

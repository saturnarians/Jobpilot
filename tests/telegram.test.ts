import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { TelegramBotApi, TelegramApiError, type Keyboard, type TelegramPort, type TelegramUpdate } from '../packages/telegram/src/telegram-api.ts';
import { TelegramLinkService, LINK_CODE_TTL_MS } from '../packages/telegram/src/telegram-link-service.ts';
import { TelegramInbox } from '../packages/telegram/src/telegram-inbox.ts';
import { TelegramBot, renderCard } from '../packages/telegram/src/telegram-bot.ts';
import { TelegramNotifier } from '../packages/telegram/src/telegram-notifier.ts';
import { RemoteApplyError, normalizeJobUrl, type RemoteApplyRequest, type RemoteApplyView } from '../packages/remote-apply/src/remote-apply-service.ts';
import { telegramConfigFromEnv } from '../packages/composition/src/remote-apply-runtime.ts';

const TOKEN = '123456789:AAEhBP0av18Ilaqwerty-ZZpQx_1234567890';
const REQUEST_ID = '0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b';

type Sent = { kind: 'message' | 'photo' | 'answer' | 'removeKeyboard'; chatId?: string; text?: string; keyboard?: Keyboard; messageId?: number };
function fakeTelegram(options: { fail?: () => TelegramApiError | null } = {}): TelegramPort & { sent: Sent[] } {
  const sent: Sent[] = [];
  const maybeFail = () => { const error = options.fail?.(); if (error) throw error; };
  return {
    sent,
    sendMessage: async (chatId, text, keyboard) => { maybeFail(); sent.push({ kind: 'message', chatId, text, keyboard }); return { messageId: sent.length }; },
    sendPhoto: async (chatId, _png, caption, keyboard) => { maybeFail(); sent.push({ kind: 'photo', chatId, text: caption, keyboard }); return { messageId: sent.length }; },
    answerCallbackQuery: async (_id, text) => { sent.push({ kind: 'answer', text }); },
    removeKeyboard: async (chatId, messageId) => { sent.push({ kind: 'removeKeyboard', chatId, messageId }); },
  };
}

async function setup() {
  const store = new SqliteStore(':memory:');
  const auth = new AuthService(store);
  const ada = await auth.register('tg-ada@example.com', 'correct-horse-battery-42');
  const ben = await auth.register('tg-ben@example.com', 'correct-horse-battery-43');
  let now = new Date();
  const links = new TelegramLinkService(store, { now: () => now });
  return { store, ada, ben, links, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}

const message = (text: string, options: { chatId?: number; from?: number; type?: 'private' | 'group' } = {}): TelegramUpdate => ({
  update_id: Math.floor(Math.random() * 1e9),
  message: { message_id: 1, date: 0, text, chat: { id: options.chatId ?? 501, type: options.type ?? 'private' }, from: { id: options.from ?? 9001 } },
});

/** In-memory stand-in for RemoteApplyService: records calls and uses the real link validation. */
function fakeRemote() {
  const calls: string[] = [];
  const requests: RemoteApplyRequest[] = [];
  return {
    calls,
    create: async (userId: string, _tenantId: string, input: { channel: 'telegram' | 'mcp'; chatId?: string | null; url: unknown }) => {
      const sourceUrl = normalizeJobUrl(input.url);
      calls.push(`create ${userId} ${input.chatId} ${sourceUrl}`);
      const request = { id: REQUEST_ID, channel: input.channel, chatId: input.chatId ?? null, sourceUrl, sessionId: null, rehearsalId: null, submitRehearsalId: null,
        state: 'RECEIVED' as const, message: null, applyEmail: null, createdAt: '', updatedAt: '', completedAt: null };
      requests.push(request);
      return { request, created: true };
    },
    approve: async (userId: string, _tenantId: string, id: string) => {
      calls.push(`approve ${userId} ${id}`);
      if (id !== REQUEST_ID) throw new RemoteApplyError('Application not found.', 'NOT_FOUND');
      return requests[0]!;
    },
    skip: async (userId: string, _tenantId: string, id: string) => { calls.push(`skip ${userId} ${id}`); return requests[0]!; },
    list: async () => requests,
    view: async () => null,
  };
}

test('a chat is linked with a one-time code, privately, to exactly one account', async () => {
  const ctx = await setup();
  try {
    const { code, expiresAt } = await ctx.links.createCode(ctx.ada.userId, ctx.ada.tenantId);
    assert.match(code, /^[A-HJ-NP-Z2-9]{10}$/);
    assert.ok(Date.parse(expiresAt) > Date.now());
    const stored = await ctx.store.queryOne<{ hash: string }>('SELECT code_hash AS hash FROM telegram_link_codes');
    assert.notEqual(stored?.hash, code, 'only the hash is stored');
    await assert.rejects(ctx.links.link({ chatId: '-100', chatType: 'group', telegramUserId: '9001', code }), /private chat/);
    const link = await ctx.links.link({ chatId: '501', chatType: 'private', telegramUserId: '9001', code: code.toLowerCase().replace(/(.{5})/, '$1-') });
    assert.equal(link.userId, ctx.ada.userId);
    assert.equal(link.sendScreenshots, true);
    await assert.rejects(ctx.links.link({ chatId: '502', chatType: 'private', telegramUserId: '9002', code }), /not valid/, 'a code works once');
    assert.equal((await ctx.links.forChat('501', '9001'))?.userId, ctx.ada.userId);
    assert.equal(await ctx.links.forChat('501', '666'), null, 'another Telegram user in the same chat id is refused');

    // Ben links the same chat: the chat now belongs to Ben only.
    const benCode = (await ctx.links.createCode(ctx.ben.userId, ctx.ben.tenantId)).code;
    await ctx.links.link({ chatId: '501', chatType: 'private', telegramUserId: '9001', code: benCode });
    assert.equal((await ctx.links.forChat('501', '9001'))?.userId, ctx.ben.userId);
    assert.equal(await ctx.links.forUser(ctx.ada.userId, ctx.ada.tenantId), null);

    const late = (await ctx.links.createCode(ctx.ada.userId, ctx.ada.tenantId)).code;
    ctx.advance(LINK_CODE_TTL_MS + 1);
    await assert.rejects(ctx.links.link({ chatId: '503', chatType: 'private', telegramUserId: '9003', code: late }), /expired/);
    for (let index = 0; index < 5; index += 1) await ctx.links.createCode(ctx.ada.userId, ctx.ada.tenantId);
    await assert.rejects(ctx.links.createCode(ctx.ada.userId, ctx.ada.tenantId), /Too many open link codes/);
    await assert.rejects(ctx.links.link({ chatId: '504', chatType: 'private', telegramUserId: '1', code: 'short' }), /not valid/);

    const auth = new AuthService(ctx.store);
    const open = (await ctx.links.createCode(ctx.ben.userId, ctx.ben.tenantId)).code;
    const reset = await auth.requestPasswordReset((await ctx.store.queryOne<{ email: string }>('SELECT email FROM users WHERE id=$1', [ctx.ben.userId]))!.email);
    await auth.resetPassword(reset!.token, 'a-new-correct-password-55');
    assert.equal(await ctx.links.forChat('501', '9001'), null, 'a password reset disconnects Telegram');
    await assert.rejects(ctx.links.link({ chatId: '501', chatType: 'private', telegramUserId: '9001', code: open }), /not valid/, 'and cancels open codes');
    await ctx.links.link({ chatId: '501', chatType: 'private', telegramUserId: '9001', code: (await ctx.links.createCode(ctx.ben.userId, ctx.ben.tenantId)).code });

    await ctx.store.execute('UPDATE users SET suspended_at=$1 WHERE id=$2', [new Date().toISOString(), ctx.ben.userId]);
    assert.equal(await ctx.links.forChat('501', '9001'), null, 'a suspended account is not served');
  } finally { ctx.store.close(); }
});

test('the bot links, takes job links, and keeps unlinked chats and groups out', async () => {
  const ctx = await setup();
  try {
    const api = fakeTelegram();
    const remote = fakeRemote();
    const bot = new TelegramBot({ api, links: ctx.links, remoteApply: remote, appOrigin: 'https://jobpilot.example' });
    await bot.handleUpdate(message('https://jobs.lever.co/acme/1'));
    assert.match(api.sent.at(-1)!.text!, /not linked.*https:\/\/jobpilot\.example\/account\/connections/s);
    assert.deepEqual(remote.calls, []);

    await bot.handleUpdate(message('hello', { type: 'group', chatId: -5 }));
    await bot.handleUpdate(message('/start ABC', { type: 'group', chatId: -5 }));
    assert.match(api.sent.at(-1)!.text!, /only in a private chat/);

    const { code } = await ctx.links.createCode(ctx.ada.userId, ctx.ada.tenantId);
    await bot.handleUpdate(message(`/start ${code}`));
    assert.match(api.sent.at(-1)!.text!, /Linked to your JobPilot account[\s\S]*nothing is submitted until you tap Submit/);

    await bot.handleUpdate(message('Look: https://jobs.lever.co/acme/1 and https://apply.workable.com/j/47DDC6EF15 also http://insecure.example/job'));
    assert.deepEqual(remote.calls, [`create ${ctx.ada.userId} 501 https://jobs.lever.co/acme/1`, `create ${ctx.ada.userId} 501 https://apply.workable.com/j/47DDC6EF15`]);
    assert.match(api.sent.at(-1)!.text!, /Only https links/);
    assert.ok(api.sent.some((item) => /Got it\. Reading the job/.test(item.text ?? '')));

    await bot.handleUpdate(message('/screenshots off'));
    assert.equal((await ctx.links.forChat('501', '9001'))?.sendScreenshots, false);
    await bot.handleUpdate(message('/status'));
    assert.match(api.sent.at(-1)!.text!, /Received: jobs\.lever\.co\/acme\/1/);
    await bot.handleUpdate(message('no link here'));
    assert.match(api.sent.at(-1)!.text!, /Send me a job link/);
    await bot.handleUpdate(message('/unlink'));
    assert.equal(await ctx.links.forUser(ctx.ada.userId, ctx.ada.tenantId), null);
  } finally { ctx.store.close(); }
});

test('Submit and Skip buttons act only for the linked user and their own requests', async () => {
  const ctx = await setup();
  try {
    const api = fakeTelegram();
    const remote = fakeRemote();
    const bot = new TelegramBot({ api, links: ctx.links, remoteApply: remote, appOrigin: 'https://jobpilot.example' });
    const { code } = await ctx.links.createCode(ctx.ada.userId, ctx.ada.tenantId);
    await ctx.links.link({ chatId: '501', chatType: 'private', telegramUserId: '9001', code });
    await remote.create(ctx.ada.userId, ctx.ada.tenantId, { channel: 'telegram', chatId: '501', url: 'https://jobs.lever.co/acme/1' });
    const tap = (data: string, from = 9001): TelegramUpdate => ({ update_id: 1, callback_query: { id: 'cb', from: { id: from }, data,
      message: { message_id: 77, date: 0, chat: { id: 501, type: 'private' } } } });

    await bot.handleUpdate(tap(`a:${REQUEST_ID}`, 666));
    assert.equal(api.sent.at(-1)!.text, 'Link this chat to JobPilot first.');
    await bot.handleUpdate(tap('a:not-an-id'));
    assert.equal(api.sent.at(-1)!.text, 'That button no longer works.');
    await bot.handleUpdate(tap('z:' + REQUEST_ID));
    assert.equal(api.sent.at(-1)!.text, 'That button no longer works.');
    assert.ok(!remote.calls.some((call) => call.startsWith('approve')));

    await bot.handleUpdate(tap(`a:${REQUEST_ID}`));
    assert.ok(remote.calls.includes(`approve ${ctx.ada.userId} ${REQUEST_ID}`));
    assert.ok(api.sent.some((item) => item.kind === 'answer' && item.text === 'Submitting…'));
    assert.ok(api.sent.some((item) => item.kind === 'removeKeyboard' && item.messageId === 77));

    await bot.handleUpdate(tap('a:99999999-9999-4999-8999-999999999999'));
    assert.equal(api.sent.at(-1)!.text, 'Application not found.');
    await bot.handleUpdate(tap(`x:${REQUEST_ID}`));
    assert.ok(remote.calls.includes(`skip ${ctx.ada.userId} ${REQUEST_ID}`));
  } finally { ctx.store.close(); }
});

test('the inbox stores each update once, handles them in order, retries and then drops failures, and forgets text', async () => {
  const ctx = await setup();
  try {
    let now = new Date();
    const inbox = new TelegramInbox(ctx.store, { now: () => now });
    assert.equal(await inbox.store({ update_id: 2, message: { text: 'second' } }), true);
    assert.equal(await inbox.store({ update_id: 1, message: { text: 'first' } }), true);
    assert.equal(await inbox.store({ update_id: 1, message: { text: 'retry' } }), false, 'Telegram retries are stored once');
    for (const bad of [null, 'x', { update_id: -1 }, { update_id: 1.5 }, { nope: true }]) assert.equal(await inbox.store(bad), false);
    assert.equal(await inbox.lastUpdateId(), 2);

    const seen: string[] = [];
    let failures = 0;
    const handler = async (update: TelegramUpdate) => {
      if (update.update_id === 2) { failures += 1; throw new Error('boom'); }
      seen.push(update.message!.text!);
    };
    assert.deepEqual(await inbox.processPending(handler), { handled: 1, failed: 1 });
    for (let pass = 0; pass < 6; pass += 1) await inbox.processPending(handler);
    assert.deepEqual(seen, ['first']);
    assert.equal(failures, 5, 'a failing update is tried 5 times, then dropped');
    const rows = await ctx.store.query<{ payload: string }>('SELECT payload_json AS payload FROM telegram_updates');
    assert.ok(rows.every((row) => row.payload === '{}'), 'message text is cleared once handled');
    now = new Date(now.getTime() + 25 * 60 * 60_000);
    assert.equal(await inbox.purge(), 2);
  } finally { ctx.store.close(); }
});

function view(overrides: Partial<RemoteApplyView> = {}): RemoteApplyView {
  return { id: REQUEST_ID, channel: 'telegram', chatId: '501', sourceUrl: 'https://jobs.lever.co/acme/1', sessionId: 's', rehearsalId: 'r', submitRehearsalId: null,
    state: 'REVIEW', message: 'Filled. Review every field.', applyEmail: null, createdAt: '', updatedAt: '', completedAt: null,
    job: { title: 'Platform *Engineer*', company: 'Acme <b>' }, formUrl: 'https://jobs.lever.co/acme/1/apply', adapterId: 'lever-rehearsal',
    fill: { total: 3, filled: 3, verified: 3, aiDrafted: 0, needsYou: [] }, hasScreenshot: true, canApprove: true, approveBlockedReason: null, email: null, aiAnswers: [], ...overrides };
}

const CHAT = { pictured: true, appOrigin: 'https://jobpilot.example' };

test('cards show plain text and offer Submit only when approval can work', () => {
  const review = renderCard(view(), CHAT);
  assert.match(review.text, /^📝 Ready for review: Platform \*Engineer\* at Acme <b>/);
  assert.deepEqual(review.keyboard[0]!.map((button) => button.callbackData), [`a:${REQUEST_ID}`, `x:${REQUEST_ID}`]);
  assert.equal(review.keyboard[1]![0]!.url, 'https://jobs.lever.co/acme/1/apply');

  const blocked = renderCard(view({ canApprove: false, approveBlockedReason: 'Submitting for you is turned off for this site. Open the form to submit.' }), CHAT);
  assert.match(blocked.text, /turned off for this site/);
  assert.ok(!blocked.keyboard.flat().some((button) => button.callbackData?.startsWith('a:')));

  const answer = (length: number) => [{ question: 'Why us?', answer: `${'x'.repeat(length)} THE END` }];
  const long = renderCard(view({ aiAnswers: answer(3000) }), CHAT);
  assert.match(long.text, /THE END/, 'AI answers are never cut');
  assert.ok(long.keyboard.flat().some((button) => button.callbackData?.startsWith('a:')));
  const tooLong = renderCard(view({ aiAnswers: answer(5000) }), CHAT);
  assert.ok(!tooLong.keyboard.flat().some((button) => button.callbackData?.startsWith('a:')), 'what does not fit in one message cannot be approved here');
  assert.match(tooLong.text, /submit it in JobPilot/);

  const email = renderCard(view({ state: 'EMAIL_APPLY', formUrl: null, fill: null, email: { to: 'jobs@acme.io', subject: 'Application: X', body: 'b',
    gmailUrl: 'https://mail.google.com/mail/?view=cm&to=jobs%40acme.io', mailtoUrl: 'mailto:jobs@acme.io' } }), CHAT);
  assert.match(email.text, /To: jobs@acme\.io/);
  assert.equal(email.keyboard[0]![0]!.url, 'https://mail.google.com/mail/?view=cm&to=jobs%40acme.io');
  assert.ok(email.keyboard.flat().every((button) => !button.url || button.url.startsWith('https://')), 'Telegram URL buttons must be https');

  const needs = renderCard(view({ state: 'NEEDS_YOU', fill: { total: 3, filled: 1, verified: 1, aiDrafted: 0, needsYou: ['Visa status', 'Salary'] } }), CHAT);
  assert.match(needs.text, /Needs your answer: Visa status; Salary/);
  assert.deepEqual(renderCard(view({ state: 'SUBMITTED', message: 'Submitted.' }), CHAT).keyboard, []);
});

test('notifications go to the linked chat once, respect the screenshot switch, and survive Telegram errors', async () => {
  const ctx = await setup();
  try {
    const { code } = await ctx.links.createCode(ctx.ada.userId, ctx.ada.tenantId);
    await ctx.links.link({ chatId: '501', chatType: 'private', telegramUserId: '9001', code });
    const marked: string[] = [];
    let pending = [{ ...view(), userId: ctx.ada.userId, tenantId: ctx.ada.tenantId }];
    const remote = {
      pendingNotifications: async () => pending.filter((item) => !marked.includes(`${item.id}:${item.state}`)),
      markNotified: async (id: string, state: string) => { marked.push(`${id}:${state}`); },
      view: async () => view(), screenshot: async () => Buffer.from([137, 80, 78, 71]),
    };
    let failWith: TelegramApiError | null = null;
    const api = fakeTelegram({ fail: () => failWith });
    const notifier = new TelegramNotifier({ api, links: ctx.links, remoteApply: remote as never, appOrigin: 'https://jobpilot.example' });

    failWith = new TelegramApiError('sendPhoto', 429, 'Too Many Requests', 3);
    assert.equal(await notifier.deliverPending(), 0);
    assert.deepEqual(marked, [], 'rate limited: kept for the next pass');
    failWith = null;
    assert.equal(await notifier.deliverPending(), 1);
    assert.equal(api.sent.at(-1)!.kind, 'photo');
    assert.equal(api.sent.at(-1)!.keyboard![0]![0]!.callbackData, `a:${REQUEST_ID}`);
    assert.equal(await notifier.deliverPending(), 0, 'sent once');

    marked.length = 0;
    await ctx.links.setScreenshots('501', false);
    await notifier.deliverPending();
    assert.equal(api.sent.at(-1)!.kind, 'message', 'screenshots off: text only');
    assert.ok(!api.sent.at(-1)!.keyboard!.flat().some((button) => button.callbackData?.startsWith('a:')), 'no Submit without the picture');
    assert.match(api.sent.at(-1)!.text!, /jobpilot\.example\/instant-apply\/sessions\/s/);

    marked.length = 0;
    await ctx.links.setScreenshots('501', true);
    const refusing = { ...api, sendPhoto: async () => { throw new TelegramApiError('sendDocument', 400, 'file is too big', null); } };
    await new TelegramNotifier({ api: refusing, links: ctx.links, remoteApply: remote as never, appOrigin: 'https://jobpilot.example' }).deliverPending();
    assert.match(api.sent.at(-1)!.text!, /submit it in JobPilot/, 'a refused picture still reaches the user, without Submit');

    marked.length = 0;
    failWith = new TelegramApiError('sendMessage', 403, 'Forbidden: bot was blocked by the user', null);
    await notifier.deliverPending();
    assert.equal(marked.length, 1, 'blocked bot: dropped, not retried forever');

    failWith = null;
    marked.length = 0;
    pending = [{ ...view({ chatId: '999' }), userId: ctx.ada.userId, tenantId: ctx.ada.tenantId }];
    const before = api.sent.length;
    await notifier.deliverPending();
    assert.equal(api.sent.length, before, 'a request from an old chat is never sent to the new one');
    assert.equal(marked.length, 1);
  } finally { ctx.store.close(); }
});

test('the Bot API client sends JSON to the right method and never leaks the token in errors', async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body });
    if (url.endsWith('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 7 } }));
    return new Response(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 5', parameters: { retry_after: 5 } }), { status: 429 });
  }) as unknown as typeof fetch;
  const api = new TelegramBotApi(TOKEN, { fetchImpl });
  assert.deepEqual(await api.sendMessage('501', 'x'.repeat(5000), [[{ text: 'Go', url: 'https://example.com' }]]), { messageId: 7 });
  assert.equal(calls[0]!.url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
  const body = calls[0]!.body as { text: string; reply_markup: unknown; parse_mode?: string };
  assert.equal(body.text.length, 4096);
  assert.equal(body.parse_mode, undefined, 'plain text only');
  assert.deepEqual(body.reply_markup, { inline_keyboard: [[{ text: 'Go', url: 'https://example.com' }]] });
  await assert.rejects(api.answerCallbackQuery('cb'), (error: TelegramApiError) => error.retryAfter === 5 && error.status === 429 && !error.message.includes(TOKEN));
  const offline = new TelegramBotApi(TOKEN, { fetchImpl: (async () => { throw new TypeError(`fetch failed for ${TOKEN}`); }) as unknown as typeof fetch });
  await assert.rejects(offline.getMe(), (error: TelegramApiError) => error.status === 0 && !error.message.includes(TOKEN));
  assert.throws(() => new TelegramBotApi('not-a-token'), /BotFather/);
});

test('Telegram configuration fails closed', () => {
  assert.equal(telegramConfigFromEnv({}), null);
  assert.equal(telegramConfigFromEnv({ JOBPILOT_TELEGRAM_BOT_TOKEN: TOKEN })?.mode, 'polling');
  assert.throws(() => telegramConfigFromEnv({ JOBPILOT_TELEGRAM_BOT_TOKEN: TOKEN, NODE_ENV: 'production' }), /WEBHOOK_SECRET/);
  assert.throws(() => telegramConfigFromEnv({ JOBPILOT_TELEGRAM_BOT_TOKEN: TOKEN, JOBPILOT_TELEGRAM_WEBHOOK_SECRET: 'short' }), /32-256/);
  assert.throws(() => telegramConfigFromEnv({ JOBPILOT_TELEGRAM_BOT_TOKEN: TOKEN, JOBPILOT_TELEGRAM_MODE: 'carrier-pigeon' }), /webhook or polling/);
  const production = telegramConfigFromEnv({ JOBPILOT_TELEGRAM_BOT_TOKEN: TOKEN, NODE_ENV: 'production', JOBPILOT_TELEGRAM_WEBHOOK_SECRET: 'a'.repeat(64),
    JOBPILOT_TELEGRAM_BOT_USERNAME: '@JobPilotBot', APP_ORIGIN: 'https://1-2-3-4.sslip.io' });
  assert.deepEqual({ mode: production?.mode, botUsername: production?.botUsername, appOrigin: production?.appOrigin },
    { mode: 'webhook', botUsername: 'JobPilotBot', appOrigin: 'https://1-2-3-4.sslip.io' });
});

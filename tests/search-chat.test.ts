import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { ApiPersistence } from '../packages/persistence/src/api-persistence.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { DailyCallBudget, type GenerationRequest } from '../packages/generation/src/text-generation.ts';
import { EMPTY_PROPOSAL, describe, isSensitive, parseMoney, parseTurn, proposalFromMemory, rulesTurn } from '../packages/search-chat/src/chat.ts';
import { readRetentionDays, SearchChatError, SearchChatService } from '../packages/search-chat/src/search-chat-service.ts';
import { renderSearchChatPage } from '../apps/api/src/pages/search-chat.ts';

test('the rules fallback reads role, place, mode, pay and words to avoid', () => {
  const read = (message: string) => describe(rulesTurn(message, EMPTY_PROPOSAL).proposal);
  assert.equal(read('I want a backend engineer role in Lagos, remote, paying at least $100k, no agencies'), 'backend engineer · Lagos · remote · USD 100K+/year · fit 7+ · not agencies');
  assert.equal(read('Looking for a senior product designer job in London, hybrid, £70k+'), 'senior product designer · London · hybrid · GBP 70K+/year · fit 7+');
  assert.equal(read('Frontend roles, avoid crypto and gambling'), 'Frontend · fit 7+ · not crypto, gambling');
  assert.match(rulesTurn('remote please', EMPTY_PROPOSAL).reply, /No AI model/);
});

test('money parsing and the sensitive-detail filter', () => {
  assert.deepEqual([parseMoney('₦15m'), parseMoney('100k GBP'), parseMoney('$120,000'), parseMoney('about 50')], [
    { amount: 15_000_000, currency: 'NGN' }, { amount: 100_000, currency: 'GBP' }, { amount: 120_000, currency: 'USD' }, null]);
  for (const value of ['visa sponsorship', 'I have two kids', 'my current salary is 40k', 'disability friendly', 'Muslim prayer breaks', 'I am 45 years old']) {
    assert.ok(isSensitive(value), value);
  }
  for (const value of ['fintech', 'TypeScript', 'Lagos', 'senior', 'USD 100k']) assert.equal(isSensitive(value), false, value);
  // A sensitive message changes nothing in the search.
  assert.equal(describe(rulesTurn("I need visa sponsorship and I'm a mother of two", EMPTY_PROPOSAL).proposal), 'any role · fit 7+');
});

test('the model may only suggest memory the user actually said, and never sensitive details or invented pay', () => {
  const said = 'Remote backend roles in fintech, at least USD 90k. I need visa sponsorship.';
  const turn = parseTurn(JSON.stringify({
    reply: 'Got it: remote backend roles in fintech, USD 90K+.',
    search: { query: 'backend', workMode: 'remote', minPay: 90000, payCurrency: 'usd', exclude: ['crypto', 'visa'] },
    remember: [
      { kind: 'INDUSTRY', value: 'fintech' }, { kind: 'WORK_MODE', value: 'REMOTE' },
      { kind: 'AVOID', value: 'visa sponsorship' }, // sensitive
      { kind: 'ROLE', value: 'Staff engineer' }, // never said
      { kind: 'HEALTH', value: 'fine' }, // unknown kind
      { kind: 'MIN_PAY', value: 'USD 90k' },
    ],
  }), EMPTY_PROPOSAL, said);
  assert.deepEqual(turn.remember, [{ kind: 'INDUSTRY', value: 'fintech' }, { kind: 'WORK_MODE', value: 'REMOTE' }, { kind: 'MIN_PAY', value: 'USD 90k' }]);
  assert.deepEqual([turn.proposal.workMode, turn.proposal.minPay, turn.proposal.payCurrency, turn.proposal.exclude], ['REMOTE', 90000, 'USD', ['crypto']]);
  // A pay figure the user never typed is dropped.
  const invented = parseTurn(JSON.stringify({ reply: 'ok', search: { minPay: 150000, payCurrency: 'USD' }, remember: [] }), EMPTY_PROPOSAL, 'remote backend jobs');
  assert.equal(invented.proposal.minPay, null);
  assert.throws(() => parseTurn('not json', EMPTY_PROPOSAL, ''), /not JSON/);
});

test('a new chat starts from memory', () => {
  const proposal = proposalFromMemory([{ kind: 'ROLE', value: 'backend engineer' }, { kind: 'SENIORITY', value: 'senior' }, { kind: 'LOCATION', value: 'Lagos' },
    { kind: 'WORK_MODE', value: 'remote' }, { kind: 'MIN_PAY', value: 'USD 80k' }, { kind: 'AVOID', value: 'crypto' }]);
  assert.equal(describe(proposal), 'senior backend engineer · Lagos · remote · USD 80K+/year · fit 7+ · not crypto');
});

async function setup(model?: (request: GenerationRequest) => string, now = () => new Date()) {
  const store = new SqliteStore(':memory:');
  const auth = new AuthService(store);
  const ada = await auth.register('ada@example.com', 'correct horse battery staple');
  const ben = await auth.register('ben@example.com', 'correct horse battery staple');
  const saved: unknown[] = [];
  const requests: GenerationRequest[] = [];
  const service = new SearchChatService(store, {
    scoring: { createSearch: async (_user, _tenant, input) => { saved.push(input); return { id: 'search-1', ...input } as never; } },
    generation: model ? { generator: { model: 'fake', generate: async (request: GenerationRequest) => { requests.push(request); return { text: model(request), model: 'fake', inputTokens: null, outputTokens: null }; } },
      budget: new DailyCallBudget(100), timeoutMs: 1000 } : null,
    retentionDays: 30, now,
  });
  return { store, service, ada, ben, saved, requests };
}

test('a chat turn updates the proposal; memory changes only when the user confirms; Save creates the search', async () => {
  const { service, ada, ben, saved, requests } = await setup(() => JSON.stringify({ reply: 'Remote backend roles in fintech, USD 90K+. Anything to avoid?',
    search: { query: 'backend engineer', workMode: 'REMOTE', minPay: 90000, payCurrency: 'USD' }, remember: [{ kind: 'INDUSTRY', value: 'fintech' }] }));
  const chat = await service.start(ada.userId, ada.tenantId);
  assert.match(chat.greeting, /Tell me about the job/);
  const turn = await service.send(ada.userId, ada.tenantId, chat.id, 'Remote backend engineer roles in fintech, at least USD 90k');
  assert.equal(turn.method, 'AI');
  assert.equal(turn.summary, 'backend engineer · remote · USD 90K+/year · fit 7+');
  assert.deepEqual(turn.remember, [{ kind: 'INDUSTRY', value: 'fintech' }]);
  assert.deepEqual(await service.memory(ada.userId, ada.tenantId), [], 'a suggestion is not memory until confirmed');
  assert.equal(requests[0].purpose, 'SEARCH_CHAT');

  await service.remember(ada.userId, ada.tenantId, turn.remember[0]);
  await assert.rejects(service.remember(ada.userId, ada.tenantId, { kind: 'AVOID', value: 'jobs without visa sponsorship' }), /does not remember personal details/);
  await assert.rejects(service.remember(ada.userId, ada.tenantId, { kind: 'PASSPORT', value: 'x' }), SearchChatError);
  await service.remember(ada.userId, ada.tenantId, { kind: 'MIN_PAY', value: 'USD 80k' });
  await service.remember(ada.userId, ada.tenantId, { kind: 'MIN_PAY', value: 'USD 90k' }); // replaces, single-valued
  assert.deepEqual((await service.memory(ada.userId, ada.tenantId)).map((item) => [item.kind, item.value]), [['INDUSTRY', 'fintech'], ['MIN_PAY', 'USD 90k']]);

  // The same suggestion is not offered again once remembered.
  assert.deepEqual((await service.send(ada.userId, ada.tenantId, chat.id, 'fintech please')).remember, []);

  const messages = await service.messages(ada.userId, ada.tenantId, chat.id);
  assert.deepEqual(messages.messages.map((message) => message.role), ['ASSISTANT', 'USER', 'ASSISTANT', 'USER', 'ASSISTANT']);
  // Owner only.
  await assert.rejects(service.messages(ben.userId, ben.tenantId, chat.id), /not found/);
  await assert.rejects(service.send(ben.userId, ben.tenantId, chat.id, 'hi'), /not found/);
  assert.deepEqual(await service.memory(ben.userId, ben.tenantId), []);

  assert.equal(saved.length, 0, 'the chat never saves a search by itself');
  await service.save(ada.userId, ada.tenantId, chat.id, '');
  assert.deepEqual(saved, [{ name: 'backend engineer · remote · USD 90K+/year', query: 'backend engineer', location: '', workMode: 'REMOTE', minScore: 7,
    minPay: 90000, payCurrency: 'USD', includeUnstatedPay: true, exclude: [] }]);

  // A new chat starts from memory.
  const next = await service.start(ada.userId, ada.tenantId);
  assert.match(next.greeting, /USD 90K\+\/year/);
  await service.forgetAll(ada.userId, ada.tenantId);
  assert.deepEqual(await service.memory(ada.userId, ada.tenantId), []);
});

test('without a model, or when it fails, the rules answer and say so', async () => {
  const offline = await setup();
  const chat = await offline.service.start(offline.ada.userId, offline.ada.tenantId);
  const turn = await offline.service.send(offline.ada.userId, offline.ada.tenantId, chat.id, 'Data analyst jobs in Nairobi, hybrid');
  assert.equal(turn.method, 'RULES');
  assert.match(turn.reply, /No AI model/);
  assert.equal(turn.summary, 'Data analyst · Nairobi · hybrid · fit 7+');

  const broken = await setup(() => 'not json');
  const other = await broken.service.start(broken.ada.userId, broken.ada.tenantId);
  const fallback = await broken.service.send(broken.ada.userId, broken.ada.tenantId, other.id, 'remote');
  assert.equal(fallback.method, 'RULES');
  assert.match(fallback.reply, /did not answer/);
  await assert.rejects(broken.service.send(broken.ada.userId, broken.ada.tenantId, other.id, '   '), /Type a message/);
});

test('chats are deleted 30 days after the last message; memory stays', async () => {
  let clock = new Date('2026-12-01T00:00:00Z');
  const { store, service, ada } = await setup(undefined, () => clock);
  const chat = await service.start(ada.userId, ada.tenantId);
  await service.send(ada.userId, ada.tenantId, chat.id, 'remote roles');
  await service.remember(ada.userId, ada.tenantId, { kind: 'WORK_MODE', value: 'REMOTE' });
  clock = new Date('2026-12-25T00:00:00Z');
  await service.send(ada.userId, ada.tenantId, chat.id, 'in Lagos'); // keeps the chat alive
  clock = new Date('2027-01-20T00:00:00Z');
  assert.equal((await service.chats(ada.userId, ada.tenantId)).length, 1);
  clock = new Date('2027-01-25T00:00:00Z');
  assert.equal(await service.purgeExpired(), 1);
  assert.deepEqual(await service.chats(ada.userId, ada.tenantId), []);
  assert.equal(Number((await store.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM search_chat_messages'))?.n), 0, 'messages go with the chat');
  assert.equal((await service.memory(ada.userId, ada.tenantId)).length, 1);
  assert.equal(readRetentionDays({}), 30);
  assert.equal(readRetentionDays({ JOBPILOT_SEARCH_CHAT_RETENTION_DAYS: '7' }), 7);
  assert.throws(() => readRetentionDays({ JOBPILOT_SEARCH_CHAT_RETENTION_DAYS: '0' }), /1 to 365/);
});

test('job list: a yearly pay floor in one currency, unstated pay optional, and words to avoid', async () => {
  const store = new SqliteStore(':memory:');
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('src','Src','https://example.com/feed','Public API','https://example.com/terms',$1,'Src','["example.com"]',1,$1,$1)`, [now]);
  const job = (id: string, title: string, company: string, pay: unknown[]) => store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,
      posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank,pay_min,pay_max,pay_currency,pay_period,pay_source)
    VALUES ($1,'src',$1,$2,$3,'Remote','REMOTE','','https://example.com/a/' || $1,'https://example.com/j/' || $1,$4,$4,$4,$1,$1,0,$5,$6,$7,$8,'STRUCTURED')`, [id, title, company, now, ...pay]);
  await job('yearly', 'Backend Engineer', 'Acme', [100000, 130000, 'USD', 'YEAR']);
  await job('monthly', 'Backend Engineer', 'Globex', [8000, 9000, 'USD', 'MONTH']); // 108k a year
  await job('low', 'Backend Engineer', 'Initech', [40000, 60000, 'USD', 'YEAR']);
  await job('gbp', 'Backend Engineer', 'Hooli', [50000, 60000, 'GBP', 'YEAR']); // other currency: not compared
  await job('nopay', 'Backend Engineer', 'Umbrella', [null, null, null, null]);
  await job('crypto', 'Backend Engineer', 'CoinCo Crypto', [200000, 250000, 'USD', 'YEAR']);
  const persistence = new ApiPersistence(store);
  const ids = async (search: object) => (await persistence.listJobs({ query: '', location: '', workMode: '', limit: 50, offset: 0, ...search })).rows.map((row) => String(row.id)).sort();
  assert.deepEqual(await ids({ minPayYearly: 100000, payCurrency: 'USD' }), ['crypto', 'gbp', 'monthly', 'nopay', 'yearly']);
  assert.deepEqual(await ids({ minPayYearly: 100000, payCurrency: 'USD', includeUnstatedPay: false }), ['crypto', 'monthly', 'yearly']);
  assert.deepEqual(await ids({ minPayYearly: 100000, payCurrency: 'USD', includeUnstatedPay: false, exclude: ['crypto'] }), ['monthly', 'yearly']);
});

test('the chat page script parses and has no backslashes to lose in the template', () => {
  const { html } = renderSearchChatPage();
  const script = html.match(/<script nonce="[^"]+">([\s\S]*)<\/script>/)![1];
  assert.doesNotThrow(() => new Function(script));
  assert.ok(!script.includes('\\'), 'page scripts live in a template literal; backslashes get eaten');
  assert.match(html, /deleted automatically 30 days/);
});

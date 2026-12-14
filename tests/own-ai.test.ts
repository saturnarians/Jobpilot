import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { SecretBox } from '../packages/security/src/secret-box.ts';
import { aiFor, DailyCallBudget, type GeneratorConfig, type GenerationRequest } from '../packages/generation/src/text-generation.ts';
import {
  BUILT_IN_PROVIDERS, CONNECTION_CHECK, OwnAiError, OwnAiKeyService, OwnKeyCallBudget, ownAiOptionsFromEnv, parseExtraProviders, type OwnAiOptions,
} from '../packages/own-ai/src/own-ai-service.ts';
import { withOwnKeys } from '../packages/composition/src/ai-runtime.ts';
import { AccountDataService } from '../packages/account/src/account-data-service.ts';

const KEY = 'sk-test-0123456789abcdefWXYZ';
const key32 = () => randomBytes(32);

/** A fake OpenAI-style provider: records each call and answers from `reply`. */
function fakeProvider(reply: (body: { response_format?: { json_schema?: { name?: string } } }, auth: string | null) => { status: number; content?: string }) {
  const calls: Array<{ url: string; auth: string | null; purpose: string | undefined }> = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    const auth = new Headers(init?.headers).get('authorization');
    calls.push({ url: String(url), auth, purpose: body.response_format?.json_schema?.name });
    const answer = reply(body, auth);
    return new Response(answer.status === 200 ? JSON.stringify({ choices: [{ message: { content: answer.content ?? '{"ok":true}' } }] }) : '{"error":"echo of secret prompt"}',
      { status: answer.status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function setup(options: Partial<OwnAiOptions> = {}) {
  const store = new SqliteStore(':memory:');
  store.db.exec(`INSERT INTO tenants (id, name, created_at) VALUES ('t1', 'T1', '2026-01-01'), ('t2', 'T2', '2026-01-01');
    INSERT INTO users (id, tenant_id, email, password_hash, created_at) VALUES ('ada', 't1', 'ada@example.com', 'x', '2026-01-01'), ('bo', 't2', 'bo@example.com', 'x', '2026-01-01')`);
  const box = new SecretBox(key32());
  const provider = fakeProvider((_body, auth) => ({ status: auth === `Bearer ${KEY}` ? 200 : 401 }));
  const service = new OwnAiKeyService(store, { box, enabled: true, dailyCalls: 5, providers: BUILT_IN_PROVIDERS, fetchImpl: provider.fetchImpl, ...options });
  return { store, box, service, provider };
}

const valid = { provider: 'groq', model: 'openai/gpt-oss-20b', apiKey: KEY, acceptDataUse: true };
const request: GenerationRequest = { ...CONNECTION_CHECK, purpose: 'SEARCH_CHAT' };

test('options: off without an encryption key, extra providers are validated', () => {
  assert.equal(ownAiOptionsFromEnv({ JOBPILOT_OWN_AI_KEYS: 'true' }).enabled, false, 'never stores keys unencrypted');
  const on = ownAiOptionsFromEnv({ JOBPILOT_OWN_AI_KEYS: 'true', JOBPILOT_DATA_ENCRYPTION_KEY: key32().toString('base64'), JOBPILOT_OWN_AI_DAILY_CALLS: '7' });
  assert.deepEqual([on.enabled, on.dailyCalls], [true, 7]);
  assert.equal(ownAiOptionsFromEnv({ JOBPILOT_DATA_ENCRYPTION_KEY: key32().toString('base64') }).enabled, false, 'off unless switched on');

  assert.deepEqual(parseExtraProviders('mistral|Mistral|https://api.mistral.ai/v1/').map((p) => [p.id, p.baseUrl, p.kind]),
    [['mistral', 'https://api.mistral.ai/v1', 'openai-compatible']]);
  assert.equal(parseExtraProviders('lab|Lab GPU|http://10.0.0.5:8000/v1')[0]?.baseUrl, 'http://10.0.0.5:8000/v1', 'http only for private hosts');
  assert.throws(() => parseExtraProviders('pub|Public|http://example.com/v1'), /must use https/);
  assert.throws(() => parseExtraProviders('Bad Id|Label|https://a.example/v1'), /not a valid id/);
  assert.throws(() => parseExtraProviders('ok|Label|not a url'), /invalid URL/);
  assert.throws(() => ownAiOptionsFromEnv({ JOBPILOT_OWN_AI_EXTRA_PROVIDERS: 'openai|Again|https://a.example/v1' }), /already a built-in/);
});

test('save: validates, tests the key, stores it encrypted and never shows it again', async () => {
  const { store, service, provider } = setup();
  for (const [input, pattern] of [
    [{ ...valid, provider: 'evil' }, /Choose a provider/],
    [{ ...valid, provider: 'https://169.254.169.254/' }, /Choose a provider/],
    [{ ...valid, model: 'gpt 4; drop' }, /model name/],
    [{ ...valid, provider: 'gemini', model: 'models/../x' }, /model name/],
    [{ ...valid, apiKey: 'short' }, /does not look like an API key/],
    [{ ...valid, apiKey: `${KEY} extra` }, /does not look like an API key/],
    [{ ...valid, acceptDataUse: 'yes' }, /Confirm that your facts/],
  ] as const) {
    await assert.rejects(service.save('ada', 't1', input), (error: unknown) => error instanceof OwnAiError && error.code === 'VALIDATION' && pattern.test(error.message));
  }
  assert.equal(provider.calls.length, 0, 'nothing is sent before the input is valid');

  const view = await service.save('ada', 't1', valid);
  assert.equal(provider.calls.length, 1);
  assert.equal(provider.calls[0]?.url, 'https://api.groq.com/openai/v1/chat/completions', 'only the listed endpoint');
  assert.deepEqual(view.key && [view.key.provider, view.key.model, view.key.keyEnding, view.key.status], ['groq', 'openai/gpt-oss-20b', 'WXYZ', 'ACTIVE']);
  assert.ok(!JSON.stringify(view).includes(KEY), 'the view never holds the key');
  const row = store.db.prepare('SELECT api_key_enc AS enc, data_use_version AS version FROM own_ai_keys WHERE user_id = ?').get('ada') as { enc: string; version: string };
  assert.match(row.enc, /^enc:v1:[0-9a-f]{8}:/);
  assert.ok(!row.enc.includes(KEY));
  assert.ok(row.version);
  assert.equal((await service.view('bo')).key, null, 'another user sees nothing');
  assert.equal((await service.view('ada')).key?.callsToday, 1, 'the test call counts toward the own-key cap');
});

test('save: a refused key, an unsupported model or an outage stores nothing, and errors never echo the provider', async () => {
  for (const [status, content, code] of [[401, undefined, 'KEY_REJECTED'], [403, undefined, 'KEY_REJECTED'], [400, undefined, 'MODEL_UNSUPPORTED'],
    [200, 'not json', 'MODEL_UNSUPPORTED'], [200, '{"ok":false}', 'MODEL_UNSUPPORTED'], [429, undefined, 'PROVIDER_UNREACHABLE'], [503, undefined, 'PROVIDER_UNREACHABLE']] as const) {
    const provider = fakeProvider(() => ({ status, content }));
    const { store, service } = setup({ fetchImpl: provider.fetchImpl });
    await assert.rejects(service.save('ada', 't1', valid), (error: unknown) => error instanceof OwnAiError && error.code === code
      && !error.message.includes('secret') && !error.message.includes(KEY));
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM own_ai_keys').get() as { n: number }).n, 0, `${status} ${content}`);
  }
});

test('routing: own key for its owner, platform model for everyone else, separate budgets', async () => {
  const { store, service, provider } = setup();
  const platformCalls: string[] = [];
  const platform: GeneratorConfig = {
    generator: { model: 'platform', async generate() { platformCalls.push('x'); return { text: '{}', model: 'platform', inputTokens: null, outputTokens: null }; } },
    budget: new DailyCallBudget(100), timeoutMs: 15_000,
  };
  const routed = withOwnKeys(platform, store, service);
  await service.save('ada', 't1', valid);

  const ada = await aiFor(routed, 'ada');
  assert.ok(ada && ada !== platform);
  assert.equal(ada.timeoutMs, 20_000);
  assert.equal(await ada.budget.consume({ purpose: 'SEARCH_CHAT', userId: 'ada' }), 'OK');
  await ada.generator.generate(request, AbortSignal.timeout(1000));
  assert.equal(provider.calls.at(-1)?.auth, `Bearer ${KEY}`, "Ada's calls carry Ada's key");
  assert.equal(platformCalls.length, 0);
  assert.equal((await platform.budget.usage()).used, 0, 'own-key calls never use the platform budget');

  assert.equal(await aiFor(routed, 'bo'), platform, 'a user without a key gets the platform model');
  assert.equal(await aiFor(routed, null), platform, 'background work without a user gets the platform model');
  assert.equal(await aiFor(routed, undefined), platform);

  // Own-key cap: 5 a day (the save's test call and the call above already used 2).
  const budget = new OwnKeyCallBudget(store, 'ada', 5);
  assert.deepEqual([await budget.consume({ purpose: 'SCORING' }), await budget.consume({ purpose: 'SCORING' }), await budget.consume({ purpose: 'SCORING' })], ['OK', 'OK', 'OK']);
  assert.equal(await budget.consume({ purpose: 'SCORING' }), 'USER_LIMIT');
  assert.equal(await budget.standing('ada'), 'USER_LIMIT');
  assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM ai_call_usage WHERE scope IN ('all', 'user:ada')").get() as { n: number }).n, 0);

  await service.remove('ada', 't1');
  assert.equal(await aiFor(routed, 'ada'), platform, 'removing the key takes effect at once (no cache)');
  await assert.rejects(service.remove('ada', 't1'), /no AI key saved/);
  await assert.rejects(service.remove('bo', 't2'), /no AI key saved/);
});

test('routing without a platform model: AI only for users with their own key', async () => {
  const { store, service } = setup();
  const routed = withOwnKeys(null, store, service);
  assert.ok(routed, 'features stay switched on');
  assert.equal(await aiFor(routed, 'bo'), null, 'no key, no platform: the non-AI fallback');
  assert.equal(await aiFor(routed, null), null);
  assert.equal(await routed.budget.consume({ purpose: 'SCORING' }), 'DAILY_LIMIT', 'the placeholder never lets a call through');
  await service.save('ada', 't1', valid);
  assert.ok(await aiFor(routed, 'ada'));
});

test('a key the provider later refuses is marked REJECTED and the platform model takes over', async () => {
  let revoked = false;
  const provider = fakeProvider(() => ({ status: revoked ? 401 : 200 }));
  const { store, service } = setup({ fetchImpl: provider.fetchImpl });
  const platform: GeneratorConfig = { generator: { model: 'p', generate: async () => ({ text: '{}', model: 'p', inputTokens: null, outputTokens: null }) }, budget: new DailyCallBudget(9), timeoutMs: 1 };
  const routed = withOwnKeys(platform, store, service);
  await service.save('ada', 't1', valid);
  revoked = true;
  const ada = await aiFor(routed, 'ada');
  await assert.rejects(ada!.generator.generate(request, AbortSignal.timeout(1000)), /HTTP 401/);
  const view = await service.view('ada');
  assert.deepEqual([view.key?.status, Boolean(view.key?.rejectedAt)], ['REJECTED', true]);
  assert.equal(await aiFor(routed, 'ada'), platform);
  revoked = false;
  assert.equal((await service.save('ada', 't1', valid)).key?.status, 'ACTIVE', 'saving a working key again re-activates it');
  assert.ok(store.db);
});

test('Gemini keys go in a header to the fixed Google endpoint', async () => {
  const seen: Array<{ url: string; key: string | null }> = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    seen.push({ url: String(url), key: new Headers(init?.headers).get('x-goog-api-key') });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }), { status: 200 });
  }) as typeof fetch;
  const { service } = setup({ fetchImpl });
  await service.save('ada', 't1', { ...valid, provider: 'gemini', model: 'gemini-2.5-flash' });
  assert.equal(seen[0]?.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
  assert.ok(!seen[0]?.url.includes(KEY));
  assert.equal(seen[0]?.key, KEY);
});

test('a lost encryption key is reported, not deleted; export never includes the key', async () => {
  const { store, service } = setup();
  await service.save('ada', 't1', valid);
  const before = (store.db.prepare('SELECT api_key_enc AS enc FROM own_ai_keys').get() as { enc: string }).enc;
  // A new data key without the old one loaded: the saved key cannot be read. It is counted and left untouched.
  const withoutOldKey = new OwnAiKeyService(store, { box: new SecretBox(key32()), enabled: true, dailyCalls: 5, providers: BUILT_IN_PROVIDERS });
  assert.deepEqual(await withoutOldKey.rotateEncryption(), { checked: 1, rotated: 0, unreadable: 1 });
  assert.equal((store.db.prepare('SELECT api_key_enc AS enc FROM own_ai_keys').get() as { enc: string }).enc, before);
  assert.equal(await withoutOldKey.activeSettings('ada'), null, 'routing treats it as no key; the user re-enters it');

  const exported = await new AccountDataService(store, { answers: async () => [], readCv: () => null, removeCv: () => undefined, cancelBilling: async () => undefined })
    .export('ada', 't1');
  const text = JSON.stringify(exported);
  assert.ok(text.includes('own_ai_keys'), 'the user sees which provider and model they saved');
  assert.ok(!text.includes('enc:v1:') && !text.includes(KEY), 'but never the key, encrypted or not');
});

test('rotation with the previous key loaded moves every saved key to the new key', async () => {
  const store = new SqliteStore(':memory:');
  store.db.exec(`INSERT INTO tenants (id, name, created_at) VALUES ('t1', 'T1', '2026-01-01');
    INSERT INTO users (id, tenant_id, email, password_hash, created_at) VALUES ('ada', 't1', 'ada@example.com', 'x', '2026-01-01')`);
  const oldKey = key32();
  const provider = fakeProvider(() => ({ status: 200 }));
  await new OwnAiKeyService(store, { box: new SecretBox(oldKey), enabled: true, dailyCalls: 5, providers: BUILT_IN_PROVIDERS, fetchImpl: provider.fetchImpl }).save('ada', 't1', valid);
  const newBox = new SecretBox(key32(), [oldKey]);
  const service = new OwnAiKeyService(store, { box: newBox, enabled: true, dailyCalls: 5, providers: BUILT_IN_PROVIDERS, fetchImpl: provider.fetchImpl });
  assert.deepEqual(await service.rotateEncryption({ dryRun: true }), { checked: 1, rotated: 1, unreadable: 0 });
  assert.deepEqual(await service.rotateEncryption(), { checked: 1, rotated: 1, unreadable: 0 });
  const enc = (store.db.prepare('SELECT api_key_enc AS enc FROM own_ai_keys').get() as { enc: string }).enc;
  assert.equal(SecretBox.parse(enc).kid, newBox.currentKeyId);
  assert.equal((await service.activeSettings('ada'))?.apiKey, KEY);
  assert.deepEqual(await service.rotateEncryption(), { checked: 1, rotated: 0, unreadable: 0 }, 'safe to re-run');
});

test('account deletion removes the key and its usage count', async () => {
  const { store, service } = setup();
  await service.save('ada', 't1', valid);
  await new AccountDataService(store, { answers: async () => [], readCv: () => null, removeCv: () => undefined, cancelBilling: async () => undefined }).delete('ada', 't1');
  assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM own_ai_keys').get() as { n: number }).n, 0);
  assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM ai_call_usage WHERE scope = 'own:ada'").get() as { n: number }).n, 0);
});

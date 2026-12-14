/** The user's own decision model: what is sent, what is accepted back, and how the key is kept (docs/features/step-chooser.md). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { SecretBox } from '../packages/security/src/secret-box.ts';
import { createDecisionModel, type DecisionServiceId } from '../packages/step-chooser/src/decision-model.ts';
import { DecisionKeyService, PICKS_PER_DAY, rotateDecisionKeys } from '../packages/step-chooser/src/decision-key-service.ts';
import { withoutUserDetails } from '../packages/browser-prefill/src/prefill-rehearsal.ts';
import { signUp, startApi } from './support/start-api.ts';

const KEY = 'sk-test-0123456789abcdef-WXYZ';
const question = { goal: 'next' as const, heading: 'About you', options: ['Onwards', 'Our blog'], questions: ['Full name'] };
const jev = (choice: string, confidence: number) => ({ answers: { step: { type: 'choice', choice, confidence } } });
const openai = (content: string) => ({ choices: [{ message: { content } }] });
const gemini = (text: string) => ({ candidates: [{ content: { parts: [{ text }] } }] });
/** A fake service: answers `body` and records each call. */
function service(body: unknown, status = 200) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

test('each service is asked at its own address with the key in a header, and only a listed option comes back', async () => {
  const cases: Array<[DecisionServiceId, unknown, number | null]> = [
    ['jev', jev('option_0', 0.9), 0], ['jev', jev('option_1', 0.69), null], ['jev', jev('none', 1), null], ['jev', jev('option_7', 1), null],
    ['openai', openai('{"option":2}'), 1], ['openai', openai('{"option":0}'), null], ['openai', openai('{"option":99}'), null], ['openai', openai('Click Submit!'), null],
    ['gemini', gemini('{"option":1}'), 0], ['gemini', gemini('null'), null], ['gemini', gemini('{"option":"1"}'), null],
  ];
  const hosts = { jev: 'https://api.typesafe.ai/', openai: 'https://api.openai.com/', gemini: 'https://generativelanguage.googleapis.com/' };
  for (const [id, answer, expected] of cases) {
    const fake = service(answer);
    assert.equal(await createDecisionModel({ service: id, apiKey: KEY, model: 'm', fetchImpl: fake.fetchImpl })(question), expected, `${id} ${JSON.stringify(answer)}`);
    const [call] = fake.calls;
    assert.ok(call!.url.startsWith(hosts[id]) && !call!.url.includes(KEY) && !call!.body.includes(KEY));
    assert.ok(Object.values(call!.headers).some((value) => value.includes(KEY)));
  }
});

test("the user's own details are blanked out of page text", async () => {
  let seen = '';
  await withoutUserDetails(async (asked) => { seen = JSON.stringify(asked); return null; },
    [{ key: 'full name', value: 'Ada Lovelace' }, { key: 'email', value: 'ada.l@example.com' }, { key: 'phone', value: '+234 (0) 800' }])(
    { goal: 'next', heading: 'Hi ADA', options: ['Continue as ada.l@example.com', 'Call +234 (0) 800'], questions: ['Is Lovelace your surname?'] });
  assert.doesNotMatch(seen, /ada|lovelace|example|234/i);
});

async function setup() {
  const api = await startApi({ JOBPILOT_DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') });
  const cookies = { ada: await signUp(api.base, 'ada@example.com'), ben: await signUp(api.base, 'ben@example.com') };
  const store = new SqliteStore(api.dbPath);
  const users = await store.query<{ id: string; tenantId: string; email: string }>('SELECT id,tenant_id AS "tenantId",email FROM users ORDER BY email');
  const call = async (cookie: string, method: string, path = '/api/v1/decision-model', body?: unknown) => {
    const response = await fetch(`${api.base}${path}`, { method, headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  return { api, store, call, cookies, ada: users[0]!, ben: users[1]!, close: async () => { store.close(); await api.stop(); } };
}

test('a key is tested, stored encrypted for its owner only, limited per day, and follows the agent switch', async (t) => {
  const ctx = await setup();
  t.after(ctx.close);
  const box = new SecretBox(randomBytes(32));
  const { ada, ben, store } = ctx;

  const refusing = new DecisionKeyService(store, box, service({}, 401).fetchImpl);
  await assert.rejects(refusing.save(ada.id, ada.tenantId, { service: 'jev', key: KEY }), /refused the test \(HTTP 401\)/);
  assert.equal((await refusing.status(ada.id, ada.tenantId)).saved, null, 'a refused key is not saved');
  await assert.rejects(new DecisionKeyService(store, null).save(ada.id, ada.tenantId, { service: 'jev', key: KEY }), /JOBPILOT_DATA_ENCRYPTION_KEY/);

  const fake = service(jev('option_0', 0.95));
  const keys = new DecisionKeyService(store, box, fake.fetchImpl);
  await keys.save(ada.id, ada.tenantId, { service: 'jev', key: ` ${KEY} ` });
  const status = await keys.status(ada.id, ada.tenantId);
  assert.deepEqual([status.saved?.service, status.saved?.model, status.saved?.last4], ['jev', 'jev-latest', 'WXYZ']);
  assert.ok(!JSON.stringify(status).includes(KEY));
  const row = (await store.queryOne<{ sealed: string }>('SELECT sealed_key AS sealed FROM decision_keys'))!;
  assert.ok(SecretBox.isEncrypted(row.sealed));
  assert.equal(await keys.chooserFor(ben.id, ben.tenantId), undefined);
  // The same ciphertext under another user's row does not open.
  await store.execute(`INSERT INTO decision_keys SELECT $1,$2,service,model,sealed_key,key_last4,updated_at FROM decision_keys`, [ben.id, ben.tenantId]);
  assert.equal(await keys.chooserFor(ben.id, ben.tenantId), undefined);
  assert.equal((await keys.status(ben.id, ben.tenantId)).saved?.readable, false, 'the page can ask for the key again');

  const choose = (await keys.chooserFor(ada.id, ada.tenantId))!;
  const before = fake.calls.length;
  for (let pick = 0; pick < PICKS_PER_DAY; pick += 1) assert.equal(await choose(question), 0);
  assert.equal(await choose(question), null, 'over the daily limit');
  assert.equal(fake.calls.length - before, PICKS_PER_DAY);

  assert.equal((await ctx.call(ctx.cookies.ada, 'PUT', '/api/v1/agents/navigator', { enabled: false })).status, 200);
  assert.equal(await keys.chooserFor(ada.id, ada.tenantId), undefined, 'switched off');
  assert.equal((await ctx.call(ctx.cookies.ada, 'PUT', '/api/v1/agents/navigator', { enabled: true })).status, 200);

  const failing = await new DecisionKeyService(store, box, (async () => { throw new Error('down'); }) as never).chooserFor(ada.id, ada.tenantId);
  await store.execute("DELETE FROM rate_limit_buckets WHERE bucket_key LIKE 'step-pick:%'");
  assert.equal(await failing!(question), null, 'an outage means the rules decide');
});

test('rotation, export, and the account page routes never reveal a key', async (t) => {
  const ctx = await setup();
  t.after(ctx.close);
  const { ada, store } = ctx;
  const [oldKey, newKey] = [randomBytes(32), randomBytes(32)];
  const fake = service(jev('option_0', 1));
  await new DecisionKeyService(store, new SecretBox(oldKey), fake.fetchImpl).save(ada.id, ada.tenantId, { service: 'jev', key: KEY });
  assert.equal((await rotateDecisionKeys(store, new SecretBox(newKey, [oldKey]))).rotated, 1);
  assert.equal((await new DecisionKeyService(store, new SecretBox(newKey)).status(ada.id, ada.tenantId)).saved?.readable, true);

  const exported = await ctx.call(ctx.cookies.ada, 'GET', '/api/v1/account/export');
  assert.equal(exported.status, 200);
  assert.doesNotMatch(exported.text, /enc:v1|sealed|decision_keys/);
  const seen = await ctx.call(ctx.cookies.ada, 'GET');
  assert.match(seen.text, /"last4":"WXYZ"/);
  assert.doesNotMatch(seen.text, /enc:v1|sealed/);
  assert.equal((await ctx.call('', 'GET')).status, 401);
  assert.equal((await ctx.call(ctx.cookies.ada, 'PUT', undefined, { service: 'http://10.0.0.1', key: KEY })).status, 400);
  assert.equal((await ctx.call(ctx.cookies.ada, 'PUT', undefined, { service: 'openai', key: 'has spaces in the middle of it' })).status, 400);
  assert.match((await ctx.call(ctx.cookies.ben, 'DELETE')).text, /"saved":null/);
  assert.match((await ctx.call(ctx.cookies.ada, 'GET')).text, /WXYZ/, "another user's Remove does not touch it");
  assert.match((await ctx.call(ctx.cookies.ada, 'DELETE')).text, /"saved":null/);
});

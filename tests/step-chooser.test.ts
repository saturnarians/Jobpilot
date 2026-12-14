/** The step chooser: what is sent, what is accepted back, and whose key it uses (docs/features/step-chooser.md). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AgentService } from '../packages/agents/src/agent-service.ts';
import { withoutUserDetails } from '../packages/browser-prefill/src/prefill-rehearsal.ts';
import { UserAdminService } from '../packages/identity/src/user-admin-service.ts';
import { ownKeyConfig } from '../packages/composition/src/ai-runtime.ts';
import { BUILT_IN_PROVIDERS, OwnAiKeyService } from '../packages/own-ai/src/own-ai-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { SecretBox } from '../packages/security/src/secret-box.ts';
import { PICKS_PER_DAY, stepChooserFor } from '../packages/step-chooser/src/step-chooser.ts';

const KEY = 'sk-test-0123456789abcdef-WXYZ';
const question = { goal: 'next' as const, heading: 'About you', options: ['Onwards', 'Our blog'], questions: ['Full name'] };

/** Ada has a saved key, Ben has none. `provider.answer` is what the provider says to a step question. */
async function setup(dailyCalls = 1000) {
  const store = new SqliteStore(':memory:');
  store.db.exec(`INSERT INTO tenants (id, name, created_at) VALUES ('t1', 'T1', '2026-01-01'), ('t2', 'T2', '2026-01-01');
    INSERT INTO users (id, tenant_id, email, password_hash, created_at) VALUES ('ada', 't1', 'ada@example.com', 'x', '2026-01-01'), ('ben', 't2', 'ben@example.com', 'x', '2026-01-01')`);
  const provider = { answer: '{"option":1}', status: 200, asked: [] as string[] };
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const step = String(init.body).includes('form_questions');
    if (step) provider.asked.push(String(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: step ? provider.answer : '{"ok":true}' } }] }), { status: step ? provider.status : 200 });
  }) as unknown as typeof fetch;
  const keys = new OwnAiKeyService(store, { box: new SecretBox(randomBytes(32)), enabled: true, dailyCalls, providers: BUILT_IN_PROVIDERS, fetchImpl });
  await keys.save('ada', 't1', { provider: 'groq', model: 'm', apiKey: KEY, acceptDataUse: true });
  const chooser = (userId: string, tenantId: string) => stepChooserFor(store, (id) => ownKeyConfig(store, keys, id), userId, tenantId);
  return { store, provider, keys, chooser };
}

test('only a listed option comes back', async () => {
  const { provider, chooser } = await setup();
  const choose = (await chooser('ada', 't1'))!;
  for (const [answer, expected] of [['{"option":1}', 0], ['{"option":2}', 1], ['{"option":0}', null], ['{"option":99}', null], ['{"option":-1}', null],
    ['{"option":1.5}', null], ['{"option":"1"}', null], ['null', null], ['Click Submit!', null]] as const) {
    provider.answer = answer;
    assert.equal(await choose(question), expected, answer);
  }
  assert.ok(provider.asked.every((body) => !body.includes(KEY)));
});

test("the user's own details are blanked out of page text", async () => {
  let seen = '';
  await withoutUserDetails(async (asked) => { seen = JSON.stringify(asked); return null; },
    [{ key: 'full name', value: 'Ada Lovelace' }, { key: 'email', value: 'ada.l@example.com' }, { key: 'phone', value: '+234 (0) 800' }])(
    { goal: 'next', heading: 'Hi ADA', options: ['Continue as ada.l@example.com', 'Call +234 (0) 800'], questions: ['Is Lovelace your surname?'] });
  assert.doesNotMatch(seen, /ada|lovelace|example|234/i);
});

test("it needs the user's own key and follows the agent switch", async () => {
  const { store, keys, chooser } = await setup();
  assert.equal(await chooser('ben', 't2'), undefined, 'no key of their own: the fixed rules decide');
  assert.equal(await chooser('ada', 't2'), undefined, 'wrong tenant');
  const agents = new AgentService(store, new UserAdminService(store));
  await agents.setForUser('ada', 'navigator', false);
  assert.equal(await chooser('ada', 't1'), undefined, 'switched off');
  await agents.setForUser('ada', 'navigator', true);
  const choose = (await chooser('ada', 't1'))!;
  await keys.remove('ada', 't1');
  assert.equal(await choose(question), null, 'a key removed during the fill is not used');
});

test('picks are limited per day, and by the cap on the key', async () => {
  const { provider, chooser } = await setup();
  const choose = (await chooser('ada', 't1'))!;
  for (let pick = 0; pick < PICKS_PER_DAY; pick += 1) assert.equal(await choose(question), 0);
  assert.equal(await choose(question), null);
  assert.equal(provider.asked.length, PICKS_PER_DAY);

  const capped = await setup(2); // the save's test call used one
  const cappedChoose = (await capped.chooser('ada', 't1'))!;
  assert.deepEqual([await cappedChoose(question), await cappedChoose(question)], [0, null]);
});

test('an outage means none; a refused key is marked and not tried again', async () => {
  const { provider, keys, chooser } = await setup();
  const choose = (await chooser('ada', 't1'))!;
  provider.status = 503;
  assert.equal(await choose(question), null);
  assert.equal((await keys.view('ada')).key?.status, 'ACTIVE');
  provider.status = 401;
  assert.equal(await choose(question), null);
  assert.equal((await keys.view('ada')).key?.status, 'REJECTED');
  assert.equal(await choose(question), null);
  assert.equal(provider.asked.length, 2);
  assert.equal(await chooser('ada', 't1'), undefined);
});

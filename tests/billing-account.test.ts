import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyPaystackWebhook, createPaystackClient, type PaystackClient } from '../packages/billing/src/paystack.ts';
import { BillingError, BillingService, PLAN_LIMITS } from '../packages/billing/src/billing-service.ts';
import { AccountDataService } from '../packages/account/src/account-data-service.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { ApiPersistence } from '../packages/persistence/src/api-persistence.ts';
import { CvStorageService } from '../packages/storage/src/cv-storage.ts';
import { ApplicationAnswersService } from '../packages/application-answers/src/answers-service.ts';
import { ResumeService } from '../packages/resume/src/resume-service.ts';
import { SecretBox } from '../packages/security/src/secret-box.ts';

const SECRET = 'sk_test_secret';
const SIGNING = 'whsec_signing_secret';

test('webhook signatures: modern header with timestamp, legacy header, and rejections', () => {
  const body = Buffer.from(JSON.stringify({ event: 'charge.success', data: {} }));
  const t = 1_760_270_400;
  const modern = createHmac('sha512', SIGNING).update(`${t}.`).update(body).digest('hex');
  const legacy = createHmac('sha512', SECRET).update(body).digest('hex');
  const keys = { secretKey: SECRET, signingSecret: SIGNING };
  assert.equal(verifyPaystackWebhook(body, { 'paystack-signature': `t=${t},v1=whk_abc:${modern}` }, keys, t + 10), true);
  assert.equal(verifyPaystackWebhook(body, { 'paystack-signature': `t=${t},v1=whk_old:${'0'.repeat(128)},v1=whk_new:${modern}` }, keys, t), true, 'any v1 may match during rotation');
  assert.equal(verifyPaystackWebhook(body, { 'paystack-signature': `t=${t},v1=whk_abc:${modern}` }, keys, t + 301), false, 'stale timestamp');
  assert.equal(verifyPaystackWebhook(Buffer.from('{"tampered":1}'), { 'paystack-signature': `t=${t},v1=whk_abc:${modern}` }, keys, t), false);
  assert.equal(verifyPaystackWebhook(body, { 'x-paystack-signature': legacy }, keys), true);
  assert.equal(verifyPaystackWebhook(body, { 'x-paystack-signature': 'abc' }, keys), false);
  assert.equal(verifyPaystackWebhook(body, {}, keys), false);
  assert.equal(verifyPaystackWebhook(body, { 'x-paystack-signature': legacy }, {}), false, 'no keys, no trust');
});

test('Paystack client only accepts a Paystack HTTPS checkout address', async () => {
  const fake = (url: string) => (async () => new Response(JSON.stringify({ status: true, data: { authorization_url: url, reference: 'ref_1' } }))) as unknown as typeof fetch;
  const ok = await createPaystackClient(SECRET, fake('https://checkout.paystack.com/abc')).initializeTransaction({ email: 'a@b.co', amountKobo: 500000, planCode: 'PLN_x', callbackUrl: 'https://app/account', metadata: {} });
  assert.equal(ok.reference, 'ref_1');
  await assert.rejects(createPaystackClient(SECRET, fake('https://evil.example/pay')).initializeTransaction({ email: 'a@b.co', amountKobo: 1, planCode: 'PLN_x', callbackUrl: 'x', metadata: {} }));
});

function fakeClient() {
  const calls: string[] = [];
  let n = 0;
  const client: PaystackClient = {
    async initializeTransaction(input) { calls.push(`init ${input.planCode} ${input.metadata.userId}`); n += 1; return { authorizationUrl: 'https://checkout.paystack.com/x', reference: `ref_${n}` }; },
    async disableSubscription(input) { calls.push(`disable ${input.code}`); },
  };
  return { client, calls };
}
const event = (type: string, data: Record<string, unknown>) => Buffer.from(JSON.stringify({ event: type, data }));
async function session(store: SqliteStore, owner: { userId: string; tenantId: string }) {
  const id = crypto.randomUUID(); const stamp = new Date().toISOString();
  await store.execute(`INSERT INTO instant_apply_sessions(id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
    VALUES($1,$2,$3,'https://example.com/jobs/1','example.com','1',$4,'EXTRACTED',$4,$4)`, [id, owner.userId, owner.tenantId, stamp]);
  return id;
}

async function setup(configured = true) {
  const store = new SqliteStore(':memory:');
  const auth = new AuthService(store);
  const a = await auth.register('bill-a@example.com', 'correct-horse-battery-42');
  const b = await auth.register('bill-b@example.com', 'correct-horse-battery-43');
  const { client, calls } = fakeClient();
  let now = new Date('2026-12-04T10:00:00.000Z');
  const billing = new BillingService(store, configured ? { client, proPlanCode: 'PLN_pro', proAmountKobo: 500000, callbackUrl: 'https://app/account' } : null, () => now);
  return { store, a, b, billing, calls, setNow: (date: string) => { now = new Date(date); } };
}

test('without Paystack configured, everyone is self-hosted with no limits', async () => {
  const ctx = await setup(false);
  try {
    assert.equal(await ctx.billing.plan(ctx.a.userId, ctx.a.tenantId), 'SELF_HOSTED');
    await ctx.billing.assertWithinLimit(ctx.a.userId, ctx.a.tenantId, 'draft');
    await assert.rejects(ctx.billing.startCheckout(ctx.a.userId, ctx.a.tenantId, 'bill-a@example.com'), (error: BillingError) => error.code === 'NOT_CONFIGURED');
  } finally { ctx.store.close(); }
});

test('checkout → payment → subscription makes the payer Pro; retries are ignored; cancellation and disable return to Free', async () => {
  const ctx = await setup();
  try {
    assert.equal(await ctx.billing.plan(ctx.a.userId, ctx.a.tenantId), 'FREE');
    await ctx.billing.startCheckout(ctx.a.userId, ctx.a.tenantId, 'bill-a@example.com');
    assert.deepEqual(ctx.calls, [`init PLN_pro ${ctx.a.userId}`]);
    assert.equal(await ctx.billing.plan(ctx.a.userId, ctx.a.tenantId), 'FREE', 'the redirect alone changes nothing');
    const charge = event('charge.success', { reference: 'ref_1', customer: { customer_code: 'CUS_a' }, plan: { plan_code: 'PLN_pro' } });
    assert.deepEqual(await ctx.billing.handleWebhook(charge), { applied: true, duplicate: false });
    assert.deepEqual(await ctx.billing.handleWebhook(charge), { applied: false, duplicate: true });
    await ctx.billing.handleWebhook(event('subscription.create', { subscription_code: 'SUB_a', email_token: 'tok_a', customer: { customer_code: 'CUS_a' }, plan: { plan_code: 'PLN_pro' }, next_payment_date: '2027-01-04T10:00:00.000Z' }));
    assert.equal(await ctx.billing.plan(ctx.a.userId, ctx.a.tenantId), 'PRO');
    assert.equal(await ctx.billing.plan(ctx.b.userId, ctx.b.tenantId), 'FREE', 'other users are unaffected');
    await assert.rejects(ctx.billing.startCheckout(ctx.a.userId, ctx.a.tenantId, 'bill-a@example.com'), (error: BillingError) => error.code === 'CONFLICT');

    await ctx.billing.cancel(ctx.a.userId, ctx.a.tenantId);
    assert.ok(ctx.calls.includes('disable SUB_a'));
    assert.equal(await ctx.billing.plan(ctx.a.userId, ctx.a.tenantId), 'PRO', 'Pro until the paid period ends');
    ctx.setNow('2027-01-05T00:00:00.000Z');
    assert.equal(await ctx.billing.plan(ctx.a.userId, ctx.a.tenantId), 'FREE');
    await ctx.billing.handleWebhook(event('subscription.disable', { subscription_code: 'SUB_a', customer: { customer_code: 'CUS_a' } }));
    assert.equal((await ctx.billing.summary(ctx.a.userId, ctx.a.tenantId)).status, 'CANCELLED');
    assert.deepEqual(await ctx.billing.handleWebhook(event('charge.success', { reference: 'ref_unknown', customer: { customer_code: 'CUS_nobody' } })), { applied: false, duplicate: false });
  } finally { ctx.store.close(); }
});

test('failed renewals drop to Free limits, and the Free plan stops at its monthly allowance', async () => {
  const ctx = await setup();
  try {
    await ctx.billing.startCheckout(ctx.a.userId, ctx.a.tenantId, 'bill-a@example.com');
    await ctx.billing.handleWebhook(event('subscription.create', { reference: 'ref_1', subscription_code: 'SUB_a', email_token: 't', customer: { customer_code: 'CUS_a' }, plan: { plan_code: 'PLN_pro' } }));
    await ctx.billing.handleWebhook(event('invoice.payment_failed', { subscription: { subscription_code: 'SUB_a' } }));
    assert.equal(await ctx.billing.plan(ctx.a.userId, ctx.a.tenantId), 'FREE');
    const persistence = new ApiPersistence(ctx.store);
    const sessionId = await session(ctx.store, ctx.b);
    for (let i = 0; i < PLAN_LIMITS.FREE.draftsPerMonth; i++) {
      await persistence.saveMaterial({ userId: ctx.b.userId, tenantId: ctx.b.tenantId, instantApplySessionId: sessionId, type: 'COVER_LETTER', content: `draft ${i}`, claims: [], warnings: [] });
    }
    await assert.rejects(ctx.billing.assertWithinLimit(ctx.b.userId, ctx.b.tenantId, 'draft'), (error: BillingError) => error.code === 'PLAN_LIMIT');
    await ctx.billing.assertWithinLimit(ctx.b.userId, ctx.b.tenantId, 'rehearsal');
    // A new month resets the allowance. The drafts above are saved with today's real date, so "next month" is computed
    // from it (a fixed date here stopped working on the day it arrived).
    const today = new Date();
    ctx.setNow(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1)).toISOString());
    await ctx.billing.assertWithinLimit(ctx.b.userId, ctx.b.tenantId, 'draft');
  } finally { ctx.store.close(); }
});

test('account export holds the user\'s data without secrets; deletion removes every row and file, and only theirs', async () => {
  const ctx = await setup();
  const dir = mkdtempSync(join(tmpdir(), 'jobpilot-account-'));
  try {
    const box = new SecretBox(randomBytes(32));
    const answers = new ApplicationAnswersService(ctx.store, box);
    const cvs = new CvStorageService(ctx.store, join(dir, 'cvs'), false);
    const persistence = new ApiPersistence(ctx.store);
    const now = new Date().toISOString();
    for (const owner of [ctx.a, ctx.b]) {
      await persistence.upsertProfileFact({ id: `fact-${owner.userId}`, userId: owner.userId, tenantId: owner.tenantId, key: 'skills', value: 'TypeScript', source: 'user_provided', now });
      await new ResumeService(ctx.store).put(owner.userId, owner.tenantId, { basics: { name: 'Someone', email: 'x@example.com' } });
      await answers.save(owner.userId, owner.tenantId, { category: 'EEO_GENDER', answer: 'Prefer not to say' });
      await cvs.upload(owner.userId, owner.tenantId, 'cv.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n%test\n'));
      await persistence.saveMaterial({ userId: owner.userId, tenantId: owner.tenantId, instantApplySessionId: await session(ctx.store, owner), type: 'COVER_LETTER', content: 'Dear team', claims: [], warnings: [] });
    }
    await ctx.billing.startCheckout(ctx.a.userId, ctx.a.tenantId, 'bill-a@example.com');
    await ctx.billing.handleWebhook(event('subscription.create', { reference: 'ref_1', subscription_code: 'SUB_a', email_token: 'secret-token', customer: { customer_code: 'CUS_a' }, plan: { plan_code: 'PLN_pro' } }));
    await new AuthService(ctx.store).login('bill-a@example.com', 'correct-horse-battery-42').catch(() => undefined);

    const service = new AccountDataService(ctx.store, {
      answers: (userId, tenantId) => answers.list(userId, tenantId), readCv: (key) => cvs.readByStorageKey(key), removeCv: (key) => cvs.removeByStorageKey(key),
      cancelBilling: (userId, tenantId) => ctx.billing.cancelForDeletion(userId, tenantId),
    });
    const exported = await service.export(ctx.a.userId, ctx.a.tenantId) as any;
    const text = JSON.stringify(exported);
    assert.equal(exported.account.email, 'bill-a@example.com');
    assert.ok(exported.data.profile_facts?.length && exported.data.resume_profiles?.length && exported.data.generated_materials?.length && exported.data.billing_accounts?.length);
    assert.equal(exported.data.application_answers[0].answer, 'Prefer not to say', 'sensitive answers are decrypted for their owner');
    assert.equal(Buffer.from(exported.data.cv_files[0].base64, 'base64').toString(), '%PDF-1.4\n%test\n');
    for (const secret of ['password_hash', 'token_hash', 'secret-token', 'subscription_email_token', 'enc:v1:']) assert.ok(!text.includes(secret), secret);
    assert.ok(!text.includes(ctx.b.userId), 'no other user\'s data');

    await ctx.store.execute("INSERT INTO ai_call_usage (day, scope, calls) VALUES ('2026-12-13', $1, 3), ('2026-12-13', $2, 3)", [`user:${ctx.a.userId}`, `user:${ctx.b.userId}`]);
    const removed = await service.delete(ctx.a.userId, ctx.a.tenantId);
    assert.deepEqual(await ctx.store.query('SELECT scope FROM ai_call_usage'), [{ scope: `user:${ctx.b.userId}` }]);
    assert.ok(removed > 5);
    assert.ok(ctx.calls.includes('disable SUB_a'), 'the subscription is stopped first');
    const leftovers: string[] = [];
    for (const { name } of await ctx.store.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")) {
      const columns = (await ctx.store.query<{ name: string }>(`PRAGMA table_info(${name})`)).map((column) => column.name);
      const key = columns.includes('user_id') ? 'user_id' : name === 'users' ? 'id' : null;
      if (key && Number((await ctx.store.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${name} WHERE ${key}=$1`, [ctx.a.userId]))?.n)) leftovers.push(name);
    }
    assert.deepEqual(leftovers, []);
    assert.equal(Number((await ctx.store.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM tenants WHERE id=$1', [ctx.a.tenantId]))?.n), 0);
    assert.equal(Number((await ctx.store.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM profile_facts WHERE user_id=$1', [ctx.b.userId]))?.n), 1, 'the other user keeps their data');
    assert.equal((await cvs.list(ctx.b.userId, ctx.b.tenantId)).length, 1);
  } finally { ctx.store.close(); }
});

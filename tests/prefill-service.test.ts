import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { PrefillError, PrefillRehearsalService, type PrefillServiceDependencies } from '../packages/browser-prefill/src/prefill-service.ts';
import type { BrowserSession, PrefillAdapterId } from '../packages/browser-prefill/src/prefill-rehearsal.ts';

const LEVER = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const SESSION_A = '11111111-1111-4111-8111-111111111111';

function fakeSession(log: string[]): BrowserSession {
  const values = new Map<string, string>();
  return {
    open: async (url) => { log.push(`open ${url}`); return { finalUrl: url }; },
    detectChallenge: async () => 'NONE',
    listFields: async () => [{ ref: '0', label: 'Email', kind: 'email', required: true, currentValue: '' }],
    fill: async (ref, value) => { values.set(ref, value); },
    selectOption: async () => undefined, upload: async () => undefined,
    readValue: async (ref) => values.get(ref) ?? '',
    screenshot: async () => new Uint8Array([137, 80, 78, 71]),
    close: async () => { log.push('close'); },
  };
}

async function setup(overrides: Partial<PrefillServiceDependencies> = {}) {
  const store = new SqliteStore(':memory:');
  const auth = new AuthService(store);
  const first = await auth.register('prefill-first@example.com', 'correct-horse-battery-42');
  const second = await auth.register('prefill-second@example.com', 'correct-horse-battery-43');
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO instant_apply_sessions(id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,'jobs.lever.co','1',$5,'EXTRACTED',$5,$5)`, [SESSION_A, first.userId, first.tenantId, LEVER, now]);
  const log: string[] = [];
  let cleaned = 0;
  const service = new PrefillRehearsalService(store, {
    enabledAdapters: () => new Set<PrefillAdapterId>(['lever-rehearsal']),
    openSession: async () => fakeSession(log),
    loadInputs: async () => ({ facts: [{ key: 'email', value: 'ada@example.com', verified: true }], materials: {}, cleanup: async () => { cleaned += 1; } }),
    ...overrides,
  });
  const request = (key: string, extra: Record<string, unknown> = {}) => service.request({ userId: first.userId, tenantId: first.tenantId, sessionId: SESSION_A, sourceUrl: LEVER, idempotencyKey: key, consent: true, ...extra });
  return { store, service, first, second, log, request, cleaned: () => cleaned };
}

test('a queued rehearsal runs once, stores a value-free report and screenshot, and never submits', async () => {
  const ctx = await setup();
  try {
    const { record, created } = await ctx.request('key-1');
    assert.equal(created, true);
    assert.equal(record.status, 'QUEUED');
    assert.equal(record.formUrl, `${LEVER}/apply`);
    await ctx.service.processPending();
    const done = await ctx.service.latest(ctx.first.userId, ctx.first.tenantId, SESSION_A);
    assert.equal(done?.status, 'READY_FOR_REVIEW');
    assert.equal(done?.submitted, false);
    assert.equal(done?.fields[0].verified, true);
    assert.ok(done?.hasScreenshot);
    assert.equal(ctx.cleaned(), 1, 'temporary CV copy is always cleaned up');
    assert.deepEqual(ctx.log, [`open ${LEVER}/apply`, 'close']);
    const row = await ctx.store.queryOne<{ report: string; submitted: number }>('SELECT report_json AS report,submitted FROM prefill_rehearsals WHERE id=$1', [record.id]);
    assert.doesNotMatch(row!.report, /ada@example\.com/);
    assert.equal(row!.submitted, 0);
    const image = await ctx.service.screenshot(ctx.first.userId, ctx.first.tenantId, SESSION_A, record.id);
    assert.deepEqual([...image!], [137, 80, 78, 71]);
  } finally { ctx.store.close(); }
});

test('requests are validated, idempotent, one at a time per job, and tenant-scoped', async () => {
  const ctx = await setup();
  try {
    await assert.rejects(ctx.request('k', { consent: false }), (error: PrefillError) => error.code === 'VALIDATION');
    await assert.rejects(ctx.request(''), (error: PrefillError) => error.code === 'VALIDATION');
    await assert.rejects(ctx.request('k', { sourceUrl: 'https://example.com/careers/1' }), (error: PrefillError) => error.code === 'VALIDATION');
    await assert.rejects(ctx.request('k', { formUrl: 'https://boards.greenhouse.io/acme/jobs/1' }), (error: PrefillError) => error.code === 'PREFILL_DISABLED');
    const first = await ctx.request('same');
    const replay = await ctx.request('same');
    assert.equal(replay.created, false);
    assert.equal(replay.record.id, first.record.id);
    await assert.rejects(ctx.request('same', { formUrl: 'https://jobs.lever.co/other/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b' }), (error: PrefillError) => error.code === 'CONFLICT');
    await assert.rejects(ctx.request('another'), (error: PrefillError) => error.code === 'CONFLICT'); // one active run per job
    assert.equal(await ctx.service.latest(ctx.second.userId, ctx.second.tenantId, SESSION_A), null);
    assert.equal(await ctx.service.screenshot(ctx.second.userId, ctx.second.tenantId, SESSION_A, first.record.id), null);
  } finally { ctx.store.close(); }
});

test('a run that waited past the consent window is blocked without opening a browser', async () => {
  let clock = new Date('2026-12-04T09:00:00.000Z');
  const ctx = await setup({ now: () => clock });
  try {
    await ctx.request('late');
    clock = new Date('2026-12-04T09:31:00.000Z');
    // The rehearsal module checks consent against real time, so make the stored consent old.
    await ctx.store.execute("UPDATE prefill_rehearsals SET consented_at='2020-01-01T00:00:00.000Z'");
    await ctx.service.processPending();
    const done = await ctx.service.latest(ctx.first.userId, ctx.first.tenantId, SESSION_A);
    assert.equal(done?.status, 'BLOCKED');
    assert.match(done!.reason!, /consent/);
    assert.deepEqual(ctx.log, []);
  } finally { ctx.store.close(); }
});

test('an expired lease is reclaimed once, then the run fails instead of looping', async () => {
  let clock = new Date('2026-12-04T09:00:00.000Z');
  const ctx = await setup({ now: () => clock });
  try {
    const { record } = await ctx.request('crash');
    // Simulate a process that died twice mid-run.
    await ctx.store.execute(`UPDATE prefill_rehearsals SET status='RUNNING',attempts=2,lease_until='2026-12-04T09:01:00.000Z' WHERE id=$1`, [record.id]);
    clock = new Date('2026-12-04T09:05:00.000Z');
    await ctx.service.processPending();
    const done = await ctx.service.latest(ctx.first.userId, ctx.first.tenantId, SESSION_A);
    assert.equal(done?.status, 'FAILED');
    assert.match(done!.reason!, /Nothing was submitted/);
    assert.deepEqual(ctx.log, []);
  } finally { ctx.store.close(); }
});

test('input loading failures end the run as FAILED with a generic reason', async () => {
  const ctx = await setup({ loadInputs: async () => { throw new Error('PROFILE_REQUIRED'); } });
  try {
    await ctx.request('no-profile');
    await ctx.service.processPending();
    const done = await ctx.service.latest(ctx.first.userId, ctx.first.tenantId, SESSION_A);
    assert.equal(done?.status, 'FAILED');
    assert.doesNotMatch(done!.reason!, /PROFILE_REQUIRED/);
  } finally { ctx.store.close(); }
});

test('screenshots are removed after the retention window', async () => {
  let clock = new Date('2026-12-04T09:00:00.000Z');
  const ctx = await setup({ now: () => clock });
  try {
    const { record } = await ctx.request('old');
    await ctx.store.execute(`UPDATE prefill_rehearsals SET consented_at=$1`, [new Date().toISOString()]);
    await ctx.service.processPending();
    await ctx.store.execute(`UPDATE prefill_rehearsals SET completed_at='2026-12-04T09:00:00.000Z'`);
    clock = new Date('2026-12-12T09:00:00.000Z');
    await ctx.service.processPending();
    assert.equal(await ctx.service.screenshot(ctx.first.userId, ctx.first.tenantId, SESSION_A, record.id), null);
  } finally { ctx.store.close(); }
});

for (const lanes of [1, 2]) test(`${lanes} browser lane(s) at once, shared fairly between users`, async () => {
  let open = 0;
  let maxOpen = 0;
  const order: string[] = [];
  const ctx = await setup({
    openSession: async () => {
      const session = fakeSession([]);
      return { ...session,
        open: async (url) => { open++; maxOpen = Math.max(maxOpen, open); order.push(url); await new Promise((resolve) => setTimeout(resolve, 30)); return { finalUrl: url }; },
        close: async () => { open--; } };
    },
  });
  try {
    const now = new Date().toISOString();
    const add = async (sessionId: string, user: { userId: string; tenantId: string }, posting: string) => {
      const url = `https://jobs.lever.co/${posting}/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b`;
      await ctx.store.execute(`INSERT INTO instant_apply_sessions(id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
        VALUES($1,$2,$3,$4,'jobs.lever.co','1',$5,'EXTRACTED',$5,$5)`, [sessionId, user.userId, user.tenantId, url, now]);
      await ctx.service.request({ userId: user.userId, tenantId: user.tenantId, sessionId, sourceUrl: url, idempotencyKey: `k-${sessionId}`, consent: true });
      await new Promise((resolve) => setTimeout(resolve, 5)); // distinct created_at
    };
    // The first user queues three jobs before the second user queues one.
    await add('21111111-1111-4111-8111-111111111111', ctx.first, 'first-a');
    await add('31111111-1111-4111-8111-111111111111', ctx.first, 'first-b');
    await add('41111111-1111-4111-8111-111111111111', ctx.first, 'first-c');
    await add('51111111-1111-4111-8111-111111111111', ctx.second, 'second-a');
    await ctx.service.processPending(lanes);
    assert.equal(maxOpen, lanes, 'never more browsers than lanes');
    assert.match(order[0], /first-a/);
    assert.match(order[1], /second-a/, 'the second user does not wait behind the first user\'s batch');
    assert.equal(order.length, 4);
    const statuses = await ctx.store.query<{ status: string }>(`SELECT status FROM prefill_rehearsals`);
    assert.ok(statuses.every((row) => row.status === 'READY_FOR_REVIEW'));
  } finally { ctx.store.close(); }
});

test('Ashby rehearsals are stored and run (migration 022 widened the adapter list)', async () => {
  const ashby = 'https://jobs.ashbyhq.com/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
  const ctx = await setup({ enabledAdapters: () => new Set<PrefillAdapterId>(['ashby-rehearsal']) });
  try {
    const sessionId = '61111111-1111-4111-8111-111111111111';
    const now = new Date().toISOString();
    await ctx.store.execute(`INSERT INTO instant_apply_sessions(id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'jobs.ashbyhq.com','1',$5,'EXTRACTED',$5,$5)`, [sessionId, ctx.first.userId, ctx.first.tenantId, ashby, now]);
    const { record } = await ctx.service.request({ userId: ctx.first.userId, tenantId: ctx.first.tenantId, sessionId, sourceUrl: ashby, idempotencyKey: 'ashby-1', consent: true });
    assert.equal(record.adapterId, 'ashby-rehearsal');
    assert.equal(record.formUrl, `${ashby}/application`);
    await ctx.service.processPending();
    assert.equal((await ctx.service.latest(ctx.first.userId, ctx.first.tenantId, sessionId))?.status, 'READY_FOR_REVIEW');
    assert.deepEqual(ctx.log, [`open ${ashby}/application`, 'close']);
    await assert.rejects(ctx.request('lever-now-off'), (error: PrefillError) => error.code === 'PREFILL_DISABLED');
  } finally { ctx.store.close(); }
});

/**
 * Tenant-aware, durable job orchestration (docs/operations/orchestration.md): whose turn it is in each queue, and
 * durable scoring claims shared by every worker process.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { PrefillRehearsalService } from '../packages/browser-prefill/src/prefill-service.ts';
import type { BrowserSession, PrefillAdapterId } from '../packages/browser-prefill/src/prefill-rehearsal.ts';
import { ScoringService } from '../packages/scoring/src/scoring-service.ts';
import { ApiPersistence } from '../packages/persistence/src/api-persistence.ts';
import { ResumeService } from '../packages/resume/src/resume-service.ts';
import { priorityOf, readTenantFairShare } from '../packages/persistence/src/fair-turns.ts';

const LEVER = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';

/** Users by name, grouped in tenants: a tenant of several users is a team or school sharing one workspace. */
async function people(store: SqliteStore, tenants: Record<string, string[]>) {
  const now = new Date().toISOString();
  const byName: Record<string, { userId: string; tenantId: string; sessionId: string }> = {};
  for (const [tenant, names] of Object.entries(tenants)) {
    const tenantId = randomUUID();
    await store.execute('INSERT INTO tenants (id, name, created_at) VALUES ($1, $2, $3)', [tenantId, tenant, now]);
    for (const name of names) {
      const userId = randomUUID(), sessionId = randomUUID();
      await store.execute(`INSERT INTO users (id, email, password_hash, tenant_id, created_at, email_verified_at) VALUES ($1, $2, 'x:y', $3, $4, $4)`, [userId, `${name}@example.com`, tenantId, now]);
      await store.execute(`INSERT INTO instant_apply_sessions(id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
        VALUES($1,$2,$3,$4,'jobs.lever.co','1',$5,'EXTRACTED',$5,$5)`, [sessionId, userId, tenantId, LEVER, now]);
      byName[name] = { userId, tenantId, sessionId };
    }
  }
  return byName;
}

function fakeSession(): BrowserSession {
  return {
    open: async (url) => ({ finalUrl: url }), detectChallenge: async () => 'NONE',
    listFields: async () => [{ ref: '0', label: 'Email', kind: 'email', required: true, currentValue: '' }],
    fill: async () => undefined, selectOption: async () => undefined, upload: async () => undefined,
    readValue: async () => 'ada@example.com', screenshot: async () => new Uint8Array([137, 80, 78, 71]), close: async () => undefined,
  };
}

async function prefillOrder(tenants: Record<string, string[]>, queue: Array<[name: string, key: string]>, fairShare = 2) {
  const store = new SqliteStore(':memory:');
  const who = await people(store, tenants);
  const names = new Map(Object.entries(who).map(([name, person]) => [person.userId, name]));
  const order: string[] = [];
  const service = new PrefillRehearsalService(store, {
    tenantFairShare: fairShare, enabledAdapters: () => new Set<PrefillAdapterId>(['lever-rehearsal']), openSession: async () => fakeSession(),
    loadInputs: async ({ userId }) => { order.push(names.get(userId)!); return { facts: [{ key: 'email', value: 'ada@example.com', verified: true }], materials: {}, cleanup: async () => undefined }; },
  });
  const now = new Date().toISOString();
  for (const [name, key] of queue) {
    const person = who[name]!;
    // One job (session) per form: a job has at most one form waiting at a time.
    const sessionId = randomUUID();
    await store.execute(`INSERT INTO instant_apply_sessions(id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'jobs.lever.co','1',$5,'EXTRACTED',$5,$5)`, [sessionId, person.userId, person.tenantId, LEVER, now]);
    await service.request({ userId: person.userId, tenantId: person.tenantId, sessionId, sourceUrl: LEVER, idempotencyKey: key, consent: true });
  }
  await service.processPending(1);
  store.close();
  return order;
}

test('forms: one user\'s batch does not hold up others; users take turns', async () => {
  const order = await prefillOrder({ a: ['ada'], b: ['bo'], c: ['cy'] },
    [['ada', 'a1'], ['ada', 'a2'], ['ada', 'a3'], ['ada', 'a4'], ['bo', 'b1'], ['cy', 'c1']]);
  assert.deepEqual(order.slice(0, 3).sort(), ['ada', 'bo', 'cy'], 'everyone gets a first form before Ada gets a second');
  assert.deepEqual(order.slice(3), ['ada', 'ada', 'ada']);
});

test('forms: tenants take turns, so a school of many users cannot take every browser from one person', async () => {
  // A tenant of four users, each with two forms, and one person on their own.
  const school = ['s1', 's2', 's3', 's4'];
  const queue: Array<[string, string]> = school.flatMap((name) => [[name, `${name}-1`], [name, `${name}-2`]] as Array<[string, string]>);
  queue.push(['solo', 'solo-1'], ['solo', 'solo-2']);
  const order = await prefillOrder({ school, own: ['solo'] }, queue);
  assert.ok(order.indexOf('solo') <= 1, `the person on their own is served first or second, not after the school's 8 (got position ${order.indexOf('solo')})`);
  assert.ok(order.lastIndexOf('solo') <= 3, 'and their second form soon after');
});

test('forms: what a person clicked goes before what the pipeline queued on its own', async () => {
  const order = await prefillOrder({ a: ['ada'], b: ['bo'] },
    [['ada', 'queue:job-1:fill'], ['ada', 'queue:job-2:fill'], ['bo', 'queue:job-3:fill'], ['bo', 'clicked-fill']]);
  assert.equal(order[0], 'bo', 'Bo clicked; the rest was automatic');
  assert.equal(priorityOf('queue:job-1:fill'), 1);
  assert.equal(priorityOf('remote-fill:abc'), 0, 'Telegram and MCP requests are a person asking');
});

async function scoringSetup(tenants: Record<string, string[]>) {
  const path = join(mkdtempSync(join(tmpdir(), 'jobpilot-claims-')), 'db.sqlite');
  const store = new SqliteStore(path);
  const who = await people(store, tenants);
  const now = new Date().toISOString();
  for (const person of Object.values(who)) {
    await store.execute(`INSERT INTO saved_searches (id, user_id, tenant_id, name, query, active, created_at, updated_at) VALUES ($1, $2, $3, 'Search', 'backend', 1, $4, $4)`,
      [randomUUID(), person.userId, person.tenantId, now]);
  }
  const service = (clock: () => Date = () => new Date()) => new ScoringService(new SqliteStore(path), { persistence: new ApiPersistence(store), resumes: new ResumeService(store), generation: null, aiPerUserPerDay: 0, now: clock });
  return { store, who, service, path };
}

test('scoring claims: two worker processes never claim the same user; a crashed one\'s users return after the lease', async () => {
  const { who, service } = await scoringSetup({ a: ['ada'], b: ['bo'], c: ['cy'] });
  const first = service(), second = service(); // two processes, one database
  // In turn rather than at once: two connections in one test process would block each other's thread; real
  // workers are separate processes, where SQLite's lock makes each claim wait its turn the same way.
  const claims = [];
  for (const [scoring, owner] of [[first, 'w1:0'], [second, 'w2:0'], [first, 'w1:1'], [second, 'w2:1']] as const) claims.push(await scoring.claimDue(owner, 0, 60_000));
  const claimed = claims.filter(Boolean).map((claim) => claim!.userId);
  assert.equal(claimed.length, 3, 'three users, three claims, the fourth finds nobody');
  assert.equal(new Set(claimed).size, 3, 'no user claimed twice');
  // w1:0 crashed mid-pass: its user comes back when the lease ends, not before.
  const crashed = claims[0]!.userId;
  assert.equal(await first.claimDue('w3:0', 0, 60_000), null);
  const later = service(() => new Date(Date.now() + 61_000));
  assert.equal((await later.claimDue('w3:0', 0, 60_000))?.userId, crashed);
  // A finished pass releases at once; a failed one holds the user back for the retry time.
  await second.releaseClaim(claims[1]!.userId, 'w2:0');
  assert.equal((await second.claimDue('w2:0', 0, 60_000))?.userId, claims[1]!.userId);
  await second.releaseClaim(claims[1]!.userId, 'w2:0', 5 * 60_000);
  // Two minutes on: the third user's lease has ended and they come back; the crashed user's new claim (taken at
  // +61 s) and the failed one are still held.
  const twoMinutesOn = service(() => new Date(Date.now() + 2 * 60_000));
  const back: string[] = [];
  for (let claim = await twoMinutesOn.claimDue('w4:0', 0, 60_000); claim; claim = await twoMinutesOn.claimDue(`w4:${back.length}`, 0, 60_000)) back.push(claim.userId);
  assert.ok(!back.includes(claims[1]!.userId), 'still held after a failure');
  assert.deepEqual(back, [claims[2]!.userId]);
  assert.ok(who.ada && who.bo && who.cy);
});

test('scoring claims: a tenant at its fair share waits while others are due, and is served when nobody else is', async () => {
  const { service } = await scoringSetup({ school: ['s1', 's2', 's3'], own: ['solo'] });
  const scoring = service();
  const tenants: string[] = [];
  for (let lane = 0; lane < 4; lane++) tenants.push((await scoring.claimDue(`w:${lane}`, 0, 60_000, 2))!.tenantId);
  const soloTenant = tenants.find((tenant, index) => tenants.indexOf(tenant) === index && tenants.filter((other) => other === tenant).length === 1)!;
  assert.ok(tenants.slice(0, 3).includes(soloTenant), 'the person on their own is claimed before the school\'s third user');
  assert.equal(tenants.length, 4, 'the school\'s third user is still claimed once nobody else is due (soft cap)');
  assert.equal(readTenantFairShare({}), 2);
  assert.throws(() => readTenantFairShare({ JOBPILOT_TENANT_FAIR_SHARE: '0' }), /1 to 1000/);
});

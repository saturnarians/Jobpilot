import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { DatabaseCallBudget } from '../packages/persistence/src/ai-call-budget.ts';
import { aiLimitsFromEnv, budgetRefusal, DailyCallBudget, generateGroundedMaterial, GenerationUnavailableError } from '../packages/generation/src/text-generation.ts';

const day = (iso: string) => () => new Date(iso);

test('the shared budget: per-user share first, then the daily total; a refused call is not counted anywhere', async () => {
  const store = new SqliteStore(':memory:');
  const budget = new DatabaseCallBudget(store, { limit: 5, perUserLimit: 2 }, day('2026-12-11T10:00:00Z'));
  assert.equal(await budget.consume({ purpose: 'SCORING', userId: 'ada' }), 'OK');
  assert.equal(await budget.consume({ purpose: 'DRAFTING', userId: 'ada' }), 'OK');
  assert.equal(await budget.consume({ purpose: 'SCORING', userId: 'ada' }), 'USER_LIMIT', 'all purposes share one allowance');
  assert.equal(await budget.consume({ purpose: 'SCORING', userId: 'bola' }), 'OK');
  assert.equal(await budget.consume({ purpose: 'SCORING', userId: 'bola' }), 'OK');
  assert.equal(await budget.consume({ purpose: 'SEARCH_CHAT', userId: 'chidi' }), 'OK');
  assert.equal(await budget.consume({ purpose: 'SEARCH_CHAT', userId: 'chidi' }), 'DAILY_LIMIT', 'five calls in total');
  assert.equal(await budget.consume({ purpose: 'CONTACTS' }), 'DAILY_LIMIT', 'calls without a user still respect the total');

  const usage = await budget.usage();
  assert.deepEqual({ used: usage.used, usersAtLimit: usage.usersAtLimit, byPurpose: usage.byPurpose },
    { used: 5, usersAtLimit: 2, byPurpose: { SCORING: 3, DRAFTING: 1, SEARCH_CHAT: 1 } });
  const chidi = store.db.prepare("SELECT calls FROM ai_call_usage WHERE scope = 'user:chidi'").get();
  assert.equal(chidi.calls, 1, 'the refused call was rolled back from chidi\'s count');
  assert.equal(await budget.standing('ada'), 'USER_LIMIT');
  assert.equal(await budget.standing('dayo'), 'DAILY_LIMIT');
});

test('a new UTC day starts from zero, old days are pruned after 35 days, and limit 0 means off', async () => {
  const store = new SqliteStore(':memory:');
  let now = new Date('2026-11-01T23:59:00Z');
  const budget = new DatabaseCallBudget(store, { limit: 1, perUserLimit: null }, () => now);
  assert.equal(await budget.consume({ purpose: 'SCORING', userId: 'ada' }), 'OK');
  assert.equal(await budget.consume({ purpose: 'SCORING', userId: 'ada' }), 'DAILY_LIMIT');
  now = new Date('2026-11-02T00:01:00Z');
  assert.equal(await budget.consume({ purpose: 'SCORING', userId: 'ada' }), 'OK', 'midnight UTC resets');
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM ai_call_usage WHERE scope LIKE 'user:%'").get().n, 0, 'no per-user rows when there is no share');
  now = new Date('2026-12-11T12:00:00Z');
  await budget.consume({ purpose: 'SCORING' });
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM ai_call_usage WHERE day < '2026-11-06'").get().n, 0, 'older than 35 days removed');
  const off = new DatabaseCallBudget(store, { limit: 0, perUserLimit: 10 });
  assert.equal(await off.consume({ purpose: 'SCORING', userId: 'ada' }), 'DAILY_LIMIT');
});

test('a restart keeps today\'s count (the old in-memory budget started again from zero)', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-ai-budget-'));
  try {
    const file = join(directory, 'jobpilot.sqlite');
    const first = new DatabaseCallBudget(new SqliteStore(file), { limit: 3, perUserLimit: null });
    for (let i = 0; i < 3; i++) assert.equal(await first.consume({ purpose: 'DRAFTING' }), 'OK');
    const afterRestart = new DatabaseCallBudget(new SqliteStore(file), { limit: 3, perUserLimit: null });
    assert.equal(await afterRestart.consume({ purpose: 'DRAFTING' }), 'DAILY_LIMIT');
    assert.equal((await afterRestart.usage()).used, 3);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('two processes at once (API and worker) never go over the daily limit together', { timeout: 60_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-ai-budget-'));
  try {
    const file = join(directory, 'jobpilot.sqlite');
    new SqliteStore(file); // migrate once, as the API does on start
    const script = `
      const { SqliteStore } = await import(${JSON.stringify(new URL('../packages/persistence/src/sqlite-store.ts', import.meta.url).href)});
      const { DatabaseCallBudget } = await import(${JSON.stringify(new URL('../packages/persistence/src/ai-call-budget.ts', import.meta.url).href)});
      const budget = new DatabaseCallBudget(new SqliteStore(process.argv[1]), { limit: 50, perUserLimit: 40 });
      // Both processes start at the same moment, so their calls interleave.
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(process.argv[2]) - Date.now())));
      let ok = 0;
      // A pause between calls, as a real model call takes time; without it one process takes every call first.
      for (let i = 0; i < 60; i++) {
        if (await budget.consume({ purpose: 'SCORING', userId: 'user-' + (i % 2) }) === 'OK') ok++;
        await new Promise((resolve) => setTimeout(resolve, 3));
      }
      process.stdout.write(String(ok));`;
    const startAt = Date.now() + 2000;
    const run = () => new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', script, file, String(startAt)], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('exit', (code) => code === 0 ? resolve(Number(out)) : reject(new Error(`child exited ${code}`)));
    });
    const [a, b] = await Promise.all([run(), run()]);
    console.log(`split between the two processes: ${a} + ${b}`);
    assert.equal(a + b, 50, `processes got ${a} and ${b} calls: exactly the limit between them`);
    const store = new SqliteStore(file);
    assert.equal(store.db.prepare("SELECT calls FROM ai_call_usage WHERE scope = 'all'").get().calls, 50);
    for (const user of ['user-0', 'user-1']) assert.ok(store.db.prepare('SELECT calls FROM ai_call_usage WHERE scope = ?').get(`user:${user}`).calls <= 40);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('limits from the environment: per-user share defaults to 100, "none" turns it off, nonsense falls back', () => {
  assert.deepEqual(aiLimitsFromEnv({}), { limit: 200, perUserLimit: 100 });
  assert.deepEqual(aiLimitsFromEnv({ JOBPILOT_LLM_DAILY_CALL_LIMIT: '5000', JOBPILOT_LLM_DAILY_CALLS_PER_USER: '40' }), { limit: 5000, perUserLimit: 40 });
  assert.deepEqual(aiLimitsFromEnv({ JOBPILOT_LLM_DAILY_CALLS_PER_USER: 'none' }), { limit: 200, perUserLimit: null });
  assert.deepEqual(aiLimitsFromEnv({ JOBPILOT_LLM_DAILY_CALL_LIMIT: '-1', JOBPILOT_LLM_DAILY_CALLS_PER_USER: '0' }), { limit: 200, perUserLimit: 100 });
});

test('a refused draft says whose limit it was and when it resets', async () => {
  const budget = new DailyCallBudget(10, undefined, 1);
  const config = { generator: { model: 'fake', generate: async () => { throw new Error('not reached'); } }, budget, timeoutMs: 1000 };
  const evidence = [{ requirement: 'Node.js', fact: { id: 'f1', key: 'skills', value: 'Node.js', verified: true } }];
  const job = { title: 'Engineer', company: 'Acme' };
  await budget.consume({ purpose: 'SCORING', userId: 'ada' });
  await assert.rejects(generateGroundedMaterial(config, 'COVER_LETTER', job, evidence, 'ada'),
    (error: GenerationUnavailableError) => error.reason === 'BUDGET_EXHAUSTED' && /your AI allowance for today.*midnight UTC/.test(error.message));
  assert.match(budgetRefusal('DAILY_LIMIT').message, /JobPilot has reached its AI limit for today/);
});

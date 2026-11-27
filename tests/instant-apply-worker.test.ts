import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { InstantApplyService } from '../packages/instant-apply/src/instant-apply-service.ts';

async function setup(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  const databasePath = join(directory, 'jobpilot.sqlite');
  const store = new SqliteStore(databasePath);
  const account = await new AuthService(store).register('worker-' + Math.random().toString(36).slice(2) + '@example.test', 'correct-horse-battery-42');
  const service = new InstantApplyService(store, { validateUrl: async (value) => new URL(value) });
  const intake = async (suffix: string) => service.createIntake(
    account.userId, account.tenantId, 'https://jobs.example.test/' + suffix, 'worker-' + suffix, '1',
  );
  return { directory, databasePath, store, account, service, intake };
}

const extractor = async (sourceUrl: string) => ({
  method: 'JSON_LD' as const,
  contentHash: 'worker-test-hash',
  job: {
    title: 'Platform Engineer', company: 'Example Systems', location: 'Remote',
    description: 'Build reliable services.', employmentType: 'FULL_TIME',
    datePosted: null, requirements: [], sourceUrl, finalUrl: sourceUrl,
  },
});

test('independent worker connections cannot claim the same SQLite outbox item', async () => {
  const ctx = await setup('jobpilot-worker-race-');
  const secondStore = new SqliteStore(ctx.databasePath);
  let extractions = 0;
  const slowExtract = async (url: string) => {
    extractions++;
    await delay(80);
    return extractor(url);
  };
  const firstWorker = new InstantApplyService(ctx.store, { validateUrl: async (value) => new URL(value), extract: slowExtract });
  const secondWorker = new InstantApplyService(secondStore, { validateUrl: async (value) => new URL(value), extract: slowExtract });
  try {
    const created = await ctx.intake('race');
    const results = await Promise.all([firstWorker.processOne('worker-a'), secondWorker.processOne('worker-b')]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(extractions, 1);
    const session = await ctx.service.getSession(created.session.id, ctx.account.userId, ctx.account.tenantId);
    assert.equal(session?.status, 'EXTRACTED');
  } finally {
    secondStore.close();
    ctx.store.close();
    rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('transient extraction failures use bounded exponential retry before succeeding', async () => {
  const ctx = await setup('jobpilot-worker-retry-');
  let attempts = 0;
  const retrying = new InstantApplyService(ctx.store, {
    validateUrl: async (value) => new URL(value),
    maxAttempts: 3,
    retryBaseMs: 100,
    retryMaxMs: 100,
    random: () => 0,
    extract: async (url) => {
      attempts++;
      if (attempts === 1) throw new Error('transient provider error');
      return extractor(url);
    },
  });
  try {
    const created = await retrying.createIntake(ctx.account.userId, ctx.account.tenantId, 'https://jobs.example.test/retry', 'worker-retry', '1');
    assert.equal(await retrying.processOne('retry-worker'), true);
    const queued = ctx.store.db.prepare('SELECT status,attempts,available_at FROM instant_apply_outbox WHERE session_id=?').get(created.session.id) as any;
    assert.equal(queued.status, 'PENDING');
    assert.equal(queued.attempts, 1);
    assert.ok(Date.parse(queued.available_at) > Date.now() - 10);
    await delay(120);
    assert.equal(await retrying.processOne('retry-worker'), true);
    const session = await ctx.service.getSession(created.session.id, ctx.account.userId, ctx.account.tenantId);
    assert.equal(session?.status, 'EXTRACTED');
    assert.equal(attempts, 2);
  } finally {
    ctx.store.close();
    rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('exhausted jobs are dead-lettered and an owner-authorized retry resets the budget', async () => {
  const ctx = await setup('jobpilot-worker-deadletter-');
  let fail = true;
  const worker = new InstantApplyService(ctx.store, {
    validateUrl: async (value) => new URL(value),
    maxAttempts: 2,
    retryBaseMs: 100,
    retryMaxMs: 100,
    random: () => 0,
    extract: async (url) => {
      if (fail) throw new Error('poison job fixture');
      return extractor(url);
    },
  });
  try {
    const created = await worker.createIntake(ctx.account.userId, ctx.account.tenantId, 'https://jobs.example.test/poison', 'worker-poison', '1');
    await worker.processOne('deadletter-worker');
    await delay(120);
    await worker.processOne('deadletter-worker');
    const dead = ctx.store.db.prepare('SELECT status,attempts,dead_lettered_at FROM instant_apply_outbox WHERE session_id=?').get(created.session.id) as any;
    assert.equal(dead.status, 'FAILED');
    assert.equal(dead.attempts, 2);
    assert.ok(dead.dead_lettered_at);
    assert.equal((await ctx.service.getSession(created.session.id, ctx.account.userId, ctx.account.tenantId))?.status, 'FAILED');

    fail = false;
    await ctx.service.retrySession(created.session.id, ctx.account.userId, ctx.account.tenantId);
    await worker.processOne('deadletter-worker');
    assert.equal((await ctx.service.getSession(created.session.id, ctx.account.userId, ctx.account.tenantId))?.status, 'EXTRACTED');
    const recovered = ctx.store.db.prepare('SELECT status,attempts,dead_lettered_at FROM instant_apply_outbox WHERE session_id=?').get(created.session.id) as any;
    assert.equal(recovered.status, 'COMPLETED');
    assert.equal(recovered.attempts, 1);
    assert.equal(recovered.dead_lettered_at, null);
  } finally {
    ctx.store.close();
    rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('standalone worker process consumes work from the same durable SQLite file', async () => {
  const ctx = await setup('jobpilot-worker-process-');
  let worker: ChildProcess | undefined;
  try {
    const created = await ctx.intake('separate-process');
    ctx.store.close();
    worker = spawn(process.execPath, ['--experimental-strip-types', 'apps/worker/src/main.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        JOBPILOT_DB_PATH: ctx.databasePath,
        JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1',
        JOBPILOT_WORKER_POLL_MS: '100',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    worker.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const db = new DatabaseSync(ctx.databasePath, { readOnly: true });
    try {
      let status = '';
      for (let attempt = 0; attempt < 100; attempt++) {
        status = String(db.prepare('SELECT status FROM instant_apply_sessions WHERE id=?').get(created.session.id)?.status ?? '');
        if (status === 'EXTRACTED') break;
        if (worker.exitCode !== null) throw new Error('Worker exited before processing the item: ' + stderr);
        await delay(50);
      }
      assert.equal(status, 'EXTRACTED', 'separate worker should consume persisted work');
      assert.equal(db.prepare('SELECT status FROM instant_apply_outbox WHERE session_id=?').get(created.session.id)?.status, 'COMPLETED');
    } finally {
      db.close();
    }
  } finally {
    if (worker && worker.exitCode === null) {
      worker.kill('SIGTERM');
      await Promise.race([new Promise<void>((resolve) => worker!.once('exit', () => resolve())), delay(3_000)]);
      if (worker.exitCode === null) worker.kill('SIGKILL');
    }
    try { ctx.store.close(); } catch { /* already closed before worker startup */ }
    rmSync(ctx.directory, { recursive: true, force: true });
  }
});

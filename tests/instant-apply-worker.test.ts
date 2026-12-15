import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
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

test('a second independent SQLite connection respects an active worker lease', async () => {
  const ctx = await setup('jobpilot-worker-race-');
  const secondStore = new SqliteStore(ctx.databasePath);
  let extractionStarted!: () => void;
  let releaseExtraction!: () => void;
  const started = new Promise<void>((resolve) => { extractionStarted = resolve; });
  const extractionGate = new Promise<void>((resolve) => { releaseExtraction = resolve; });
  let extractions = 0;
  const blockedExtract = async (url: string) => {
    extractions++;
    extractionStarted();
    await extractionGate;
    return extractor(url);
  };
  const firstWorker = new InstantApplyService(ctx.store, { validateUrl: async (value) => new URL(value), extract: blockedExtract });
  const secondWorker = new InstantApplyService(secondStore, { validateUrl: async (value) => new URL(value), extract: blockedExtract });
  try {
    const created = await ctx.intake('race');
    const firstRun = firstWorker.processOne('worker-a');
    await started; // The first claim has committed; its lease is live while extraction runs.
    assert.equal(await secondWorker.processOne('worker-b'), false);
    releaseExtraction();
    assert.equal(await firstRun, true);
    assert.equal(extractions, 1);
    const session = await ctx.service.getSession(created.session.id, ctx.account.userId, ctx.account.tenantId);
    assert.equal(session?.status, 'EXTRACTED');
  } finally {
    releaseExtraction?.();
    secondStore.close();
    ctx.store.close();
    rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('expired worker leases are reclaimed and exhausted crashed jobs are dead-lettered', async () => {
  const ctx = await setup('jobpilot-worker-lease-expiry-');
  const worker = new InstantApplyService(ctx.store, { validateUrl: async (value) => new URL(value), maxAttempts: 3, extract: extractor });
  try {
    const recovered = await worker.createIntake(ctx.account.userId, ctx.account.tenantId, 'https://jobs.example.test/recover', 'worker-recover', '1');
    const expiredAt = new Date(Date.now() - 1_000).toISOString();
    ctx.store.db.prepare(`UPDATE instant_apply_outbox SET status='PROCESSING',attempts=1,lease_owner='crashed-worker:old',
      lease_until=?,updated_at=? WHERE session_id=?`).run(expiredAt, expiredAt, recovered.session.id);
    ctx.store.db.prepare(`UPDATE instant_apply_sessions SET status='PROCESSING',updated_at=? WHERE id=?`).run(expiredAt, recovered.session.id);

    assert.equal(await worker.processOne('replacement-worker'), true);
    assert.equal((await worker.getSession(recovered.session.id, ctx.account.userId, ctx.account.tenantId))?.status, 'EXTRACTED');
    assert.equal(ctx.store.db.prepare('SELECT attempts FROM instant_apply_outbox WHERE session_id=?').get(recovered.session.id)?.attempts, 2);

    const exhausted = await worker.createIntake(ctx.account.userId, ctx.account.tenantId, 'https://jobs.example.test/exhausted', 'worker-exhausted', '1');
    ctx.store.db.prepare(`UPDATE instant_apply_outbox SET status='PROCESSING',attempts=max_attempts,
      lease_owner='crashed-worker:last',lease_until=?,updated_at=? WHERE session_id=?`).run(expiredAt, expiredAt, exhausted.session.id);
    ctx.store.db.prepare(`UPDATE instant_apply_sessions SET status='PROCESSING',updated_at=? WHERE id=?`).run(expiredAt, exhausted.session.id);

    assert.equal(await worker.processOne('replacement-worker'), false);
    const dead = ctx.store.db.prepare('SELECT status,dead_lettered_at FROM instant_apply_outbox WHERE session_id=?').get(exhausted.session.id) as any;
    assert.equal(dead.status, 'FAILED');
    assert.ok(dead.dead_lettered_at);
    assert.equal((await worker.getSession(exhausted.session.id, ctx.account.userId, ctx.account.tenantId))?.status, 'FAILED');
  } finally {
    ctx.store.close();
    rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('a stale worker cannot overwrite the result after another worker reclaims its lease', async () => {
  const ctx = await setup('jobpilot-worker-fencing-');
  const secondStore = new SqliteStore(ctx.databasePath);
  let extractionStarted!: () => void;
  let releaseExtraction!: () => void;
  const started = new Promise<void>((resolve) => { extractionStarted = resolve; });
  const gate = new Promise<void>((resolve) => { releaseExtraction = resolve; });
  const staleWorker = new InstantApplyService(ctx.store, {
    validateUrl: async (value) => new URL(value),
    extract: async (url) => {
      extractionStarted();
      await gate;
      const result = await extractor(url);
      return { ...result, job: { ...result.job, title: 'Stale worker result' } };
    },
  });
  const replacementWorker = new InstantApplyService(secondStore, {
    validateUrl: async (value) => new URL(value),
    extract: async (url) => {
      const result = await extractor(url);
      return { ...result, job: { ...result.job, title: 'Replacement worker result' } };
    },
  });
  try {
    const created = await ctx.intake('fencing');
    const staleRun = staleWorker.processOne('worker-stale', 5_000);
    await started;
    const expiredAt = new Date(Date.now() - 1_000).toISOString();
    ctx.store.db.prepare('UPDATE instant_apply_outbox SET lease_until=?,updated_at=? WHERE session_id=?')
      .run(expiredAt, expiredAt, created.session.id);
    assert.equal(await replacementWorker.processOne('worker-replacement', 5_000), true);
    releaseExtraction();
    assert.equal(await staleRun, true);

    const session = await ctx.service.getSession(created.session.id, ctx.account.userId, ctx.account.tenantId);
    assert.equal(session?.status, 'EXTRACTED');
    assert.equal(session?.job?.title, 'Replacement worker result');
    const outbox = ctx.store.db.prepare('SELECT status,attempts,lease_owner FROM instant_apply_outbox WHERE session_id=?').get(created.session.id) as any;
    assert.equal(outbox.status, 'COMPLETED');
    assert.equal(outbox.attempts, 2);
    assert.equal(outbox.lease_owner, null);
  } finally {
    releaseExtraction?.();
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

test('a restarted standalone worker reclaims an expired lease from a crashed worker', async () => {
  const ctx = await setup('jobpilot-worker-restart-');
  let worker: ChildProcess | undefined;
  let stderr = '';
  try {
    const created = await ctx.intake('worker-restart');
    ctx.store.close();
    const db = new DatabaseSync(ctx.databasePath);
    const expiredAt = new Date(Date.now() - 1_000).toISOString();
    db.prepare(`UPDATE instant_apply_outbox SET status='PROCESSING',attempts=1,lease_owner='previous-process:claim',
      lease_until=?,updated_at=? WHERE session_id=?`).run(expiredAt, expiredAt, created.session.id);
    db.prepare(`UPDATE instant_apply_sessions SET status='PROCESSING',updated_at=? WHERE id=?`).run(expiredAt, created.session.id);
    db.close();

    worker = spawn(process.execPath, ['--experimental-strip-types', 'apps/worker/src/main.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_ENV: 'test', JOBPILOT_DB_PATH: ctx.databasePath,
        JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1', JOBPILOT_WORKER_POLL_MS: '100' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    worker.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const reader = new DatabaseSync(ctx.databasePath, { readOnly: true });
    try {
      let status = '';
      for (let attempt = 0; attempt < 100; attempt++) {
        status = String(reader.prepare('SELECT status FROM instant_apply_sessions WHERE id=?').get(created.session.id)?.status ?? '');
        if (status === 'EXTRACTED') break;
        if (worker.exitCode !== null) throw new Error('Replacement worker exited before recovery: ' + stderr);
        await delay(50);
      }
      assert.equal(status, 'EXTRACTED', 'new worker process should reclaim the expired lease');
      const row = reader.prepare('SELECT status,attempts,lease_owner FROM instant_apply_outbox WHERE session_id=?').get(created.session.id) as any;
      assert.equal(row.status, 'COMPLETED');
      assert.equal(row.attempts, 2);
      assert.equal(row.lease_owner, null);
    } finally {
      reader.close();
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

test('two standalone worker processes do not duplicate a live outbox claim', async () => {
  const ctx = await setup('jobpilot-worker-process-');
  const workers: ChildProcess[] = [];
  let workerStderr = '';
  const startWorker = () => {
    const child = spawn(process.execPath, ['--experimental-strip-types', 'apps/worker/src/main.ts'], {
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
    child.stderr?.on('data', (chunk: Buffer) => { workerStderr += chunk.toString(); });
    workers.push(child);
    return child;
  };
  try {
    const created = await ctx.intake('slow');
    ctx.store.close();
    const db = new DatabaseSync(ctx.databasePath, { readOnly: true });
    try {
      const first = startWorker();
      let status = '';
      for (let attempt = 0; attempt < 100; attempt++) {
        status = String(db.prepare('SELECT status FROM instant_apply_sessions WHERE id=?').get(created.session.id)?.status ?? '');
        if (status === 'PROCESSING') break;
        if (first.exitCode !== null) throw new Error('First worker exited before claiming the item: ' + workerStderr);
        await delay(25);
      }
      assert.equal(status, 'PROCESSING', 'first worker should hold a live lease during the fixture extraction');
      const second = startWorker();
      let completed = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        const row = db.prepare('SELECT status,attempts FROM instant_apply_outbox WHERE session_id=?').get(created.session.id) as any;
        if (row?.status === 'COMPLETED') {
          assert.equal(row.attempts, 1, 'the second process must not claim the live lease');
          completed = true;
          break;
        }
        if (first.exitCode !== null || second.exitCode !== null) throw new Error('A worker exited unexpectedly: ' + workerStderr);
        await delay(50);
      }
      assert.equal(completed, true, 'a standalone worker should complete the persisted job');
    } finally {
      db.close();
    }
  } finally {
    for (const worker of workers) {
      if (worker.exitCode !== null) continue;
      worker.kill('SIGTERM');
      await Promise.race([new Promise<void>((resolve) => worker.once('exit', () => resolve())), delay(3_000)]);
      if (worker.exitCode === null) worker.kill('SIGKILL');
    }
    try { ctx.store.close(); } catch { /* already closed before worker startup */ }
    rmSync(ctx.directory, { recursive: true, force: true });
  }
});

test('worker --once scores, auto-prepares opted-in matches, reads their pages, sends task spans and exits', async (t) => {
  const ctx = await setup('jobpilot-worker-once-');
  const { ResumeService } = await import('../packages/resume/src/resume-service.ts');
  const { ApiPersistence } = await import('../packages/persistence/src/api-persistence.ts');
  const { ScoringService, PIPELINE_CONSENT_VERSION } = await import('../packages/scoring/src/scoring-service.ts');
  const { userId, tenantId } = ctx.account;
  const resumes = new ResumeService(ctx.store);
  await resumes.put(userId, tenantId, { basics: { label: 'Platform Engineer' }, skills: [{ name: 'TypeScript', keywords: ['Node.js'] }] });
  const now = new Date().toISOString();
  await ctx.store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('fixture','Fixture','https://example.com/feed','Public API','https://example.com/terms',$1,'Fixture','["example.com"]',1,$1,$1)`, [now]);
  for (const id of ['one', 'two']) {
    await ctx.store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key,dedupe_rank)
      VALUES ($1,'fixture',$1,'Platform Engineer','Fixture Systems','Remote','REMOTE','TypeScript and Node.js.','https://example.com/jobs/' || $1,'https://example.com/jobs/' || $1,$2,$2,$2,$1,$1,0)`, [id, now]);
  }
  const scoring = new ScoringService(ctx.store, { persistence: new ApiPersistence(ctx.store), resumes, generation: null, aiPerUserPerDay: 0 });
  const search = await scoring.createSearch(userId, tenantId, { name: 'Platform', query: 'platform', minScore: 5 });
  await scoring.setAutomation(userId, tenantId, search.id, { autoPrepare: true, consent: { version: PIPELINE_CONSENT_VERSION, prepare: true } }, async () => false);
  ctx.store.close();

  // A stand-in for Tempo: collects the OTLP span batches the worker sends.
  const spanBatches: string[] = [];
  const collector = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk; });
    request.on('end', () => { if (request.url === '/v1/traces') spanBatches.push(body); response.end(); });
  });
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => collector.close(() => resolve())));

  const child = spawn(process.execPath, ['--experimental-strip-types', 'apps/worker/src/main.ts', '--once'], {
    cwd: process.cwd(),
    env: { ...process.env, NODE_ENV: 'test', JOBPILOT_DB_PATH: ctx.databasePath, JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1', JOBPILOT_WORKER_POLL_MS: '100',
      JOBPILOT_LLM_PROVIDER: '', GEMINI_API_KEY: '', JOBPILOT_AUTO_PREPARE_PER_USER_PER_DAY: '1',
      OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${(collector.address() as AddressInfo).port}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(null); }, 30_000);
    child.once('exit', (exitCode) => { clearTimeout(timer); resolve(exitCode); });
  });
  try {
    assert.equal(code, 0, `worker --once should exit cleanly. ${output}`);
    assert.match(output, /"event":"recommendations_pass"/);
    assert.match(output, /"event":"pipeline_advanced"/);
    const spans = spanBatches.flatMap((body) => JSON.parse(body).resourceSpans[0].scopeSpans[0].spans as Array<{ name: string; status: { code: number } }>);
    const names = new Set(spans.map((span) => span.name));
    for (const name of ['score', 'pipeline_advance', 'extract']) assert.ok(names.has(name), `a ${name} span was sent; got ${[...names].join(', ')}`);
    assert.ok(spans.every((span) => span.status.code === 1), 'no task failed');
    assert.doesNotMatch(spanBatches.join(''), /example\.com|@/, 'no job URLs or emails in the spans');
    const reader = new DatabaseSync(ctx.databasePath, { readOnly: true });
    const rows = reader.prepare(`SELECT q.status, q.prepared_by AS preparedBy, s.status AS sessionStatus FROM application_queue q
      LEFT JOIN instant_apply_sessions s ON s.id = q.session_id ORDER BY q.status`).all() as Array<{ status: string; preparedBy: string | null; sessionStatus: string | null }>;
    reader.close();
    assert.equal(rows.length, 2);
    const prepared = rows.filter((row) => row.preparedBy === 'PIPELINE');
    assert.equal(prepared.length, 1, 'the daily cap of 1 holds');
    assert.equal(prepared[0].sessionStatus, 'EXTRACTED', 'the page was read before exiting');
  } finally { rmSync(ctx.directory, { recursive: true, force: true }); }
});

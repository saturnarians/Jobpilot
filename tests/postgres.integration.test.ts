/**
 * PostgreSQL behaviour (docs/operations/postgres.md), with real concurrency SQLite never has. Runs with
 * JOBPILOT_TEST_POSTGRES set to a server with pgvector and pg_trgm; each test gets its own database.
 */
import test from 'node:test';
import { readdirSync } from 'node:fs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PostgresDatabase, prepareStatement } from '../packages/persistence/src/postgres-database.ts';
import { chosenDatabase } from '../packages/persistence/src/open-database.ts';
import { VectorIndex } from '../packages/vector-search/src/vector-index.ts';
import { ScoringService } from '../packages/scoring/src/scoring-service.ts';
import { ApiPersistence } from '../packages/persistence/src/api-persistence.ts';
import { ResumeService } from '../packages/resume/src/resume-service.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { freshTestDatabase, testPostgresUrl } from './support/test-postgres.ts';

const skip = !testPostgresUrl() && 'set JOBPILOT_TEST_POSTGRES';

async function database(t: test.TestContext, connections = 4) {
  const fresh = await freshTestDatabase();
  const db = new PostgresDatabase(fresh.url, { maxConnections: connections });
  t.after(async () => { await db.close(); await fresh.drop(); });
  return { db, url: fresh.url };
}

test('which database: DATABASE_URL picks PostgreSQL; production needs a deliberate choice', () => {
  assert.equal(chosenDatabase({}), 'sqlite');
  assert.equal(chosenDatabase({ DATABASE_URL: 'postgres://x/y' }), 'postgres');
  assert.equal(chosenDatabase({ DATABASE_URL: 'postgres://x/y', JOBPILOT_DATABASE: 'sqlite' }), 'sqlite');
  assert.throws(() => chosenDatabase({ NODE_ENV: 'production' }), /Set DATABASE_URL/);
  assert.equal(chosenDatabase({ NODE_ENV: 'production', JOBPILOT_DATABASE: 'sqlite' }), 'sqlite');
  assert.throws(() => chosenDatabase({ JOBPILOT_DATABASE: 'postgres' }), /needs DATABASE_URL/);
});

test('placeholders: one parameter per use, unused ones dropped, booleans as 0/1', () => {
  assert.deepEqual(prepareStatement('SELECT $2, $1, $2', ['a', 'b', 'unused']), { statement: 'SELECT $1, $2, $3', parameters: ['b', 'a', 'b'] });
  assert.deepEqual(prepareStatement('SELECT $1', [true]).parameters, [1]);
  assert.deepEqual(prepareStatement('SELECT $1', [undefined]).parameters, [null]);
  assert.throws(() => prepareStatement('SELECT $2', ['a']), /no matching parameter/);
});

test('numbers come back as numbers, as from SQLite', { skip }, async (t) => {
  const { db } = await database(t);
  const row = await db.queryOne<{ n: number; total: number; big: number }>("SELECT COUNT(*) AS n, SUM(x) AS total, 1735689600000::bigint AS big FROM (VALUES (1), (2)) v(x)");
  assert.deepEqual(row, { n: 2, total: 3, big: 1735689600000 });
});

test('migrating: two processes starting at once apply the schema once', { skip }, async (t) => {
  const server = testPostgresUrl()!;
  const postgres = (await import('postgres')).default;
  const name = `jobpilot_test_empty_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = postgres(server, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const url = new URL(server); url.pathname = `/${name}`;
  const a = new PostgresDatabase(url.toString(), { maxConnections: 1 }), b = new PostgresDatabase(url.toString(), { maxConnections: 1 });
  t.after(async () => { await a.close(); await b.close(); await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
  const [first, second] = await Promise.all([a.migrate(), b.migrate()]);
  const files = readdirSync(new URL('../packages/persistence/postgres/', import.meta.url)).filter((file) => /^\d{3}_.*\.sql$/.test(file)).length;
  assert.deepEqual([first, second].map((applied) => applied.length).sort((x, y) => x - y), [0, files], 'one applied every file, the other found them done');
  const latest = Math.max(49, ...readdirSync(new URL('../packages/persistence/postgres/', import.meta.url)).map((file) => Number(file.slice(0, 3))).filter((n) => n > 1));
  assert.equal((await a.queryOne<{ v: number }>('SELECT MAX(version) AS v FROM schema_migrations'))!.v, latest);
  assert.deepEqual(await a.migrate(), [], 'a restart changes nothing');
});

test('rate limits hold under 50 requests at the same moment', { skip }, async (t) => {
  const { db } = await database(t, 10);
  const answers = await Promise.all(Array.from({ length: 50 }, () => db.consumeRateLimit('login:100.64.0.1', 10, 60_000)));
  assert.equal(answers.filter(Boolean).length, 10);
});

test('transactions: concurrent read-then-write is as safe as SQLite\'s one writer (retried on conflict)', { skip }, async (t) => {
  const { db } = await database(t, 10);
  const { userId } = await new AuthService(db).register('counter@example.com', 'correct horse battery staple');
  // 20 transactions each read a count and write count + 1: without serializable isolation some would be lost.
  await db.execute("INSERT INTO agent_runs (id, agent_id, user_id, summary, created_at) VALUES ('counter', 'scorer', $1, '0', 'x')", [userId]);
  await Promise.all(Array.from({ length: 20 }, () => db.transaction(async (tx) => {
    const row = await tx.queryOne<{ summary: string }>("SELECT summary FROM agent_runs WHERE id = 'counter'");
    await tx.execute("UPDATE agent_runs SET summary = $1 WHERE id = 'counter'", [String(Number(row!.summary) + 1)]);
  })));
  assert.equal((await db.queryOne<{ summary: string }>("SELECT summary FROM agent_runs WHERE id = 'counter'"))!.summary, '20');
});

test('scoring claims: two processes claiming at the same moment never take the same user', { skip }, async (t) => {
  const { db, url } = await database(t);
  const auth = new AuthService(db);
  const now = new Date().toISOString();
  for (let i = 0; i < 12; i++) {
    const { userId, tenantId } = await auth.register(`claim-${i}@example.com`, 'correct horse battery staple');
    await db.execute(`INSERT INTO saved_searches (id, user_id, tenant_id, name, query, active, created_at, updated_at) VALUES ($1, $2, $3, 'S', 'backend', 1, $4, $4)`, [randomUUID(), userId, tenantId, now]);
  }
  const processes = [new PostgresDatabase(url, { maxConnections: 4 }), new PostgresDatabase(url, { maxConnections: 4 })];
  t.after(async () => { for (const p of processes) await p.close(); });
  const scorers = processes.map((p) => new ScoringService(p, { persistence: new ApiPersistence(p), resumes: new ResumeService(p), generation: null, aiPerUserPerDay: 0 }));
  // 16 lanes across two processes, all at once, for 12 users.
  const claims = await Promise.all(Array.from({ length: 16 }, (_, lane) => scorers[lane % 2]!.claimDue(`p${lane % 2}:${lane}`, 0, 60_000)));
  const users = claims.filter(Boolean).map((claim) => claim!.userId);
  assert.equal(users.length, 12, 'every user claimed once, four lanes found nobody');
  assert.equal(new Set(users).size, 12);
});

test('vector search on pgvector: HNSW index, nearest by cosine, pruned with the job', { skip }, async (t) => {
  const { db } = await database(t);
  const now = new Date().toISOString();
  await db.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at) VALUES ('s','S','https://e.example','t','S','[]',1,$1,$1)`, [now]);
  for (const id of ['a', 'b', 'c']) {
    await db.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,apply_url,source_url,first_seen_at,last_seen_at,content_hash,active) VALUES ($1,'s',$1,$1,'C','https://e.example','https://e.example',$2,$2,$1,1)`, [id, now]);
  }
  const index = VectorIndex.open(db);
  assert.equal(await index.prepare('test-model', 3), true);
  await index.upsert([
    { jobId: 'a', contentHash: 'a', vector: new Float32Array([1, 0, 0]) },
    { jobId: 'b', contentHash: 'b', vector: new Float32Array([0.9, 0.1, 0]) },
    { jobId: 'c', contentHash: 'c', vector: new Float32Array([0, 0, 1]) },
  ], now);
  const nearest = await index.nearest(new Float32Array([1, 0, 0]), 2);
  assert.deepEqual(nearest.map((n) => n.jobId), ['a', 'b']);
  assert.ok(nearest[0]!.similarity > 0.99 && nearest[1]!.similarity > 0.9);
  assert.ok(await db.queryOne("SELECT 1 AS ok FROM pg_indexes WHERE indexname = 'job_vectors_hnsw'"), 'HNSW index');
  await index.upsert([{ jobId: 'a', contentHash: 'a2', vector: new Float32Array([0, 1, 0]) }], now);
  assert.equal((await index.nearest(new Float32Array([0, 1, 0]), 1))[0]!.jobId, 'a', 'an update replaces the vector');
  await db.execute("UPDATE jobs SET active = 0 WHERE id = 'c'");
  assert.equal(await index.prune(), 1);
  assert.equal((await db.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM job_vectors'))!.n, 2, 'the vector went with its job');
  assert.equal(await index.prepare('other-model', 4), true, 'a new model rebuilds');
  assert.equal((await index.counts()).embedded, 0);
});

test('job search uses the trigram indexes for "contains this word"', { skip }, async (t) => {
  const { db } = await database(t);
  const now = new Date().toISOString();
  await db.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at) VALUES ('s','S','https://e.example','t','S','[]',1,$1,$1)`, [now]);
  await db.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,description,apply_url,source_url,first_seen_at,last_seen_at,content_hash,active)
    SELECT 'j' || g, 's', 'j' || g, CASE WHEN g % 500 = 0 THEN 'Kubernetes Platform Engineer' ELSE 'Role ' || g END, 'Company ' || g, 'Text ' || g,
      'https://e.example', 'https://e.example', $1, $1, 'h' || g, 1 FROM generate_series(1, 20000) g`, [now]);
  await db.executeScript('ANALYZE jobs');
  const plan = (await db.query<{ 'QUERY PLAN': string }>("EXPLAIN SELECT id FROM jobs WHERE lower(title) LIKE '%kubernetes%'")).map((row) => row['QUERY PLAN']).join('\n');
  assert.match(plan, /jobs_title_trgm/, plan);
  const found = await new ApiPersistence(db).listJobs({ query: 'kubernetes', location: '', workMode: '', limit: 100, offset: 0 });
  assert.deepEqual([found.rows.length, found.total], [40, 40], 'every match, through the app\'s own search');
});

test('account deletion removes every row of the user, with references checked at commit', { skip }, async (t) => {
  const { db } = await database(t);
  const { createAccountRuntime } = await import('../packages/composition/src/account-runtime.ts');
  const { userId, tenantId } = await new AuthService(db).register('leaving@example.com', 'correct horse battery staple');
  await new ResumeService(db).put(userId, tenantId, { basics: { name: 'Leaving' } });
  const account = createAccountRuntime(db, { applicationAnswers: { list: async () => [] } as never, cvStorage: { removeByStorageKey: () => undefined, readByStorageKey: () => null } as never });
  const exported = await account.accountData.export(userId, tenantId);
  assert.ok(Object.keys(exported.data as Record<string, unknown>).some((table) => table.startsWith('resume')), 'the export finds tables through information_schema');
  assert.ok(await account.accountData.delete(userId, tenantId) > 0);
  assert.equal(await db.queryOne('SELECT 1 AS ok FROM users WHERE id = $1', [userId]), undefined);
});

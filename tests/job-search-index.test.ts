import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { ApiPersistence, trigramMatchQuery, type JobSearch } from '../packages/persistence/src/api-persistence.ts';
import type { DatabasePort } from '../packages/persistence/src/database-port.ts';
import { TtlCache } from '../apps/api/src/http/ttl-cache.ts';

// Jobs chosen to probe the edges of "contains this text": case, accents, words inside words, short queries,
// title-only synonyms, pay and exclusions, duplicates across sources, inactive jobs.
const JOBS: Array<[id: string, source: string, title: string, company: string, location: string, description: string | null, active?: number]> = [
  ['a1', 'employer', 'Senior Backend Engineer', 'Acme', 'Berlin', 'Node.js and Postgres. Kubernetes nice to have.'],
  ['a2', 'aggregator', 'Senior Backend Engineer', 'Acme', 'Berlin', 'Copy of the Acme job from an aggregator.'],
  ['b1', 'employer', 'Financial Analyst', 'Banco', 'Lagos, Nigeria', 'Excel, modelling, reporting.'],
  ['c1', 'employer', 'Node.js Developer', 'Crafty', 'Remote', null],
  ['d1', 'aggregator', 'Data Engineer', 'Dataco', 'London', 'Spark, Airflow, re-engineering pipelines.'],
  ['e1', 'employer', 'QA Tester', 'Quality Ltd', 'Remote', 'Manual and automated QA.'],
  ['f1', 'employer', 'Café Manager', 'Crème Co', 'Paris', 'Run the café. ÉQUIPE de 5.'],
  ['g1', 'employer', 'Crypto Trader', 'CoinHub', 'Remote', 'Trading desk.'],
  ['h1', 'employer', 'Backend Engineer (old)', 'Gone Inc', 'Berlin', 'No longer open.', 0],
  ['i1', 'employer', 'UX/UI Designer', 'Pixel "Studio"', 'Berlin', 'Figma; 100% remote-friendly.'],
];
const SEARCHES: Array<Partial<JobSearch>> = [
  {}, { query: 'engineer' }, { query: 'ENGINEER' }, { query: 'backend' }, { query: 'kubernetes' }, { query: 'finance' },
  { query: 'qa' }, { query: 'ui' }, { query: 'café' }, { query: 'CAFÉ' }, { query: 'équipe' }, { query: 'engineering' },
  { query: 'node.js' }, { query: '100%' }, { query: '"studio"' }, { query: 'senior backend engineer' }, { query: 'zzz' },
  { location: 'berlin' }, { query: 'engineer', location: 'berlin' }, { query: 'engineer', exclude: ['acme'] },
  { query: 'trader', minPayYearly: 50_000, payCurrency: 'USD' }, { workMode: 'REMOTE' }, { query: 'developer' },
  { query: 'data engineer' }, { query: 'e' }, { query: 'en' }, { query: 'eng', offset: 1, limit: 2 },
  // Other spellings (TERM_GROUPS): the index and the scan must agree on these too.
  { query: 'k8s' }, { query: 'postgresql' }, { query: 'nodejs' }, { query: 'quality assurance' }, { query: 'user experience' },
];

function seed(): { store: SqliteStore; persistence: ApiPersistence; scan: ApiPersistence } {
  const store = new SqliteStore(':memory:');
  const now = '2026-12-11T00:00:00.000Z';
  for (const source of ['employer', 'aggregator']) {
    store.db.prepare(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
      VALUES (?,?,'https://example.com/feed','Public API','https://example.com/terms',?,?,'["example.com"]',1,?,?)`).run(source, source, now, source, now, now);
  }
  insertJobs(store, JOBS);
  // The same persistence without the index: the old scan, as the reference for "results did not change".
  const scanPort = new Proxy(store, { get: (target, key) => key === 'jobSearchIndex' ? false : (target as never)[key] }) as unknown as DatabasePort;
  return { store, persistence: new ApiPersistence(store), scan: new ApiPersistence(scanPort) };
}

function insertJobs(store: SqliteStore, jobs: typeof JOBS) {
  const insert = store.db.prepare(`INSERT INTO jobs(id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,
    posted_at,first_seen_at,last_seen_at,content_hash,active,dedupe_key,dedupe_rank) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  jobs.forEach(([id, source, title, company, location, description, active = 1], index) => {
    insert.run(id, source, id, title, company, location, location === 'Remote' ? 'REMOTE' : 'ONSITE', description, `https://example.com/${id}`,
      `https://example.com/${id}`, `2026-12-${String(10 - (index % 9)).padStart(2, '0')}T00:00:00Z`, '2026-12-01T00:00:00Z', '2026-12-10T00:00:00Z',
      id, active, `${company}|${title}`.toLowerCase(), source === 'employer' ? 0 : 2);
  });
}

const search = (overrides: Partial<JobSearch>): JobSearch => ({ query: '', location: '', workMode: '', limit: 50, offset: 0, ...overrides });
const ids = (rows: Record<string, unknown>[]) => rows.map((row) => String(row.id));

test('indexed search returns exactly what the old full scan returned, in the same order', async () => {
  const { store, persistence, scan } = seed();
  assert.equal(store.jobSearchIndex, true);
  for (const item of SEARCHES) {
    const [indexed, scanned] = await Promise.all([persistence.listJobs(search(item)), scan.listJobs(search(item))]);
    assert.deepEqual(ids(indexed.rows), ids(scanned.rows), JSON.stringify(item));
    assert.equal(indexed.total, scanned.total, JSON.stringify(item));
  }
  // Spot checks that the edges really are exercised.
  assert.deepEqual(ids((await persistence.listJobs(search({ query: 'engineer' }))).rows).sort(), ['a1', 'd1'], 'duplicate a2 and inactive h1 hidden');
  assert.ok(ids((await persistence.listJobs(search({ query: 'finance' }))).rows).includes('b1'), 'title synonyms still work');
  assert.ok(ids((await persistence.listJobs(search({ query: 'engineering' }))).rows).includes('d1'), 'words inside words still match');
});

test('the index follows inserts, edits, deletes (as the collector writes them) and survives VACUUM', async () => {
  const { store, persistence, scan } = seed();
  const find = async (query: string) => ids((await persistence.listJobs(search({ query }))).rows);
  insertJobs(store, [['n1', 'employer', 'Rust Engineer', 'Ferris', 'Remote', 'Systems work.']]);
  assert.deepEqual(await find('rust'), ['n1']);
  store.db.prepare('UPDATE jobs SET title = ?, description = ? WHERE id = ?').run('Go Engineer', 'Gophers welcome.', 'n1');
  assert.deepEqual(await find('rust'), []);
  assert.deepEqual(await find('gophers'), ['n1']);
  // The collector rewrites every column on each sighting; unchanged text must not re-index (WHEN clause).
  store.db.prepare('UPDATE jobs SET title = title, company = company, description = description, last_seen_at = ? WHERE id = ?').run('2026-12-11T00:00:00Z', 'n1');
  assert.deepEqual(await find('gophers'), ['n1']);
  store.db.prepare('DELETE FROM jobs WHERE id = ?').run('n1');
  assert.deepEqual(await find('gophers'), []);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM job_search_ids WHERE job_id = 'n1'").get().n, 0);
  store.db.exec('VACUUM');
  for (const item of SEARCHES) assert.deepEqual(ids((await persistence.listJobs(search(item))).rows), ids((await scan.listJobs(search(item))).rows), `after VACUUM ${JSON.stringify(item)}`);
});

test('the migration indexes jobs that existed before it ran', () => {
  const store = new SqliteStore(':memory:');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM job_search').get().n, 0);
  store.db.exec(`DELETE FROM schema_migrations WHERE version = 30; DROP TRIGGER jobs_search_insert; DROP TABLE job_search; DROP TABLE job_search_ids`);
  const now = '2026-12-11T00:00:00.000Z';
  store.db.prepare(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('s','s','https://example.com/feed','Public API','https://example.com/terms',?,'s','["example.com"]',1,?,?)`).run(now, now, now);
  store.db.prepare(`INSERT INTO jobs(id,source_id,external_id,title,company,apply_url,source_url,first_seen_at,last_seen_at,content_hash,dedupe_key)
    VALUES('old','s','old','Legacy Engineer','Old Co','https://x','https://x',?,?,'h','k')`).run(now, now);
  (store as unknown as { applyOnce(version: number, file: string): void }).applyOnce(30, '030_job_search_index.sql');
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM job_search WHERE job_search MATCH '\"leg\" AND \"gac\"'").get().n, 1);
});

test('the jobs page count stops at its limit; internal callers still get exact totals', async () => {
  const { persistence } = seed();
  const capped = await persistence.listJobs(search({ countLimit: 3 }));
  assert.equal(capped.total, 3);
  assert.equal(capped.totalIsLowerBound, true);
  const exact = await persistence.listJobs(search({}));
  assert.equal(exact.total, 8);
  assert.equal(exact.totalIsLowerBound, undefined);
  const under = await persistence.listJobs(search({ query: 'engineer', countLimit: 3 }));
  assert.deepEqual([under.total, under.totalIsLowerBound], [2, undefined]);
});

test('the duplicate check stays on the dedupe_key index (no job-by-job comparison of every job)', () => {
  const { store } = seed();
  const plan = store.db.prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) FROM jobs j WHERE j.active = 1 AND NOT EXISTS (SELECT 1 FROM jobs d
    WHERE d.dedupe_key = j.dedupe_key AND d.source_id <> j.source_id AND +d.active = 1)`).all().map((row: { detail: string }) => row.detail).join(' | ');
  assert.match(plan, /SEARCH d USING (COVERING )?INDEX jobs_dedupe_key_idx/);
});

test('trigram queries: pieces of 3, quotes escaped, too-short phrases fall back to scanning', () => {
  assert.equal(trigramMatchQuery(['Node']), '("nod" AND "ode")');
  assert.equal(trigramMatchQuery(['a"bc']), '("a""b" AND """bc")');
  assert.equal(trigramMatchQuery(['qa']), null);
  assert.equal(trigramMatchQuery(['engineer', 'qa']), null, 'one short phrase means no index for the whole search');
  assert.equal(trigramMatchQuery(['café']), '("caf" AND "afé")');
});

test('listing cache: expires, evicts least recently used, and shares one load between simultaneous requests', async () => {
  let clock = 0;
  const cache = new TtlCache<number>({ ttlMs: 30_000, maxEntries: 2, now: () => clock });
  cache.set('a', 1); cache.set('b', 2);
  assert.equal(cache.get('a'), 1); // a is now most recent
  cache.set('c', 3);
  assert.equal(cache.get('b'), undefined, 'b was least recently used');
  clock = 30_000;
  assert.equal(cache.get('a'), undefined, 'expired');
  let loads = 0;
  const load = async () => { loads++; await new Promise((resolve) => setTimeout(resolve, 10)); return 42; };
  assert.deepEqual(await Promise.all([cache.getOrLoad('x', load), cache.getOrLoad('x', load), cache.getOrLoad('x', load)]), [42, 42, 42]);
  assert.equal(loads, 1);
  await assert.rejects(cache.getOrLoad('y', async () => { throw new Error('db down'); }));
  assert.equal(cache.get('y'), undefined, 'failures are not cached');
});

test('other spellings: "k8s" finds Kubernetes, "PostgreSQL" finds Postgres, anywhere in the job; short words never match inside others', async () => {
  const { persistence } = seed();
  const found = async (query: string) => ids((await persistence.listJobs(search({ query }))).rows).sort();
  assert.deepEqual(await found('k8s'), ['a1'], 'in the description');
  assert.deepEqual(await found('postgresql'), ['a1']);
  assert.deepEqual(await found('nodejs'), ['a1', 'c1'], 'title and description');
  assert.deepEqual(await found('quality assurance'), ['e1'], 'through the QA job titles: "QA" alone is too short to search for');
  assert.deepEqual(await found('k8s developer'), [], 'a rewritten phrase still has to appear as a phrase');
});

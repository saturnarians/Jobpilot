import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { AccountDataService } from '../packages/account/src/account-data-service.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { ApiPersistence } from '../packages/persistence/src/api-persistence.ts';
import { EmbeddingError, OpenAiCompatibleEmbedder, jobText, vectorSearchFromEnv, type Embedder } from '../packages/vector-search/src/embedder.ts';
import { embedWaitingJobs, VectorIndex } from '../packages/vector-search/src/vector-index.ts';
import { SimilarJobs } from '../packages/vector-search/src/similar-jobs.ts';
import { wordMatchReason } from '../packages/matching/src/roles.ts';
import { conceptVector } from './support/concept-embeddings.ts';

class ConceptEmbedder implements Embedder {
  calls: string[][] = [];
  failNext = false;
  readonly model: string;
  constructor(model = 'concepts-v1') { this.model = model; }
  async embed(texts: string[]): Promise<Float32Array[]> {
    this.calls.push(texts);
    if (this.failNext) { this.failNext = false; throw new EmbeddingError('model down'); }
    return texts.map(conceptVector);
  }
}

const NOW = '2026-12-26T10:00:00.000Z';
type Row = [id: string, title: string, description: string, location?: string, active?: number, source?: string];
function seed(rows: Row[]): { store: SqliteStore; persistence: ApiPersistence } {
  const store = new SqliteStore(':memory:');
  for (const source of ['employer', 'aggregator']) {
    store.db.prepare(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at)
      VALUES (?,?,'https://example.com/feed','Public API',?,'["example.com"]',1,?,?)`).run(source, source, source, NOW, NOW);
  }
  const insert = store.db.prepare(`INSERT INTO jobs(id,source_id,external_id,title,company,location,description,apply_url,source_url,posted_at,
    first_seen_at,last_seen_at,content_hash,active,dedupe_key,dedupe_rank) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  rows.forEach(([id, title, description, location = 'Remote', active = 1, source = 'employer'], index) => insert.run(id, source, id, title, 'Acme', location, description,
    `https://example.com/${id}`, `https://example.com/${id}`, `2026-12-${String(20 - index).padStart(2, '0')}T00:00:00Z`, NOW, NOW, `hash-${id}`, active,
    `acme|${title}`.toLowerCase(), source === 'employer' ? 0 : 2));
  return { store, persistence: new ApiPersistence(store) };
}
const search = (query: string, extra: object = {}) => ({ query, location: '', workMode: '', limit: 20, offset: 0, ...extra });

test('settings: off by default; local and openai-compatible need sane values; plain http only to a model on this machine', () => {
  assert.equal(vectorSearchFromEnv({}), null);
  assert.equal(vectorSearchFromEnv({ JOBPILOT_VECTOR_SEARCH: 'off' }), null);
  const local = vectorSearchFromEnv({ JOBPILOT_VECTOR_SEARCH: 'local' })!;
  assert.deepEqual([local.embedder.model, local.minSimilarity, local.maxSimilar], ['Xenova/all-MiniLM-L6-v2', 0.5, 10]);
  const ollama = vectorSearchFromEnv({ JOBPILOT_VECTOR_SEARCH: 'openai-compatible', JOBPILOT_EMBEDDING_BASE_URL: 'http://localhost:11434/v1' })!;
  assert.equal(ollama.embedder.model, 'nomic-embed-text');
  assert.throws(() => vectorSearchFromEnv({ JOBPILOT_VECTOR_SEARCH: 'openai-compatible' }), /needs JOBPILOT_EMBEDDING_BASE_URL/);
  assert.throws(() => vectorSearchFromEnv({ JOBPILOT_VECTOR_SEARCH: 'openai-compatible', JOBPILOT_EMBEDDING_BASE_URL: 'http://models.example.com/v1' }), /must use https/);
  assert.throws(() => vectorSearchFromEnv({ JOBPILOT_VECTOR_SEARCH: 'yes' }), /off, local or openai-compatible/);
  assert.throws(() => vectorSearchFromEnv({ JOBPILOT_VECTOR_SEARCH: 'local', JOBPILOT_VECTOR_MIN_SIMILARITY: '2' }), /between 0 and 1/);
  assert.throws(() => vectorSearchFromEnv({ JOBPILOT_VECTOR_SEARCH: 'local', JOBPILOT_VECTOR_MAX_SIMILAR: '2.5' }), /whole number/);
});

test('an OpenAI-compatible server (Ollama): vectors in input order, the model\'s prefix, the key sent, bad answers refused', async () => {
  const seen: Array<{ body: { model: string; input: string[] }; auth: string | undefined }> = [];
  let answer: (input: string[]) => { status: number; body: unknown } = (input) => ({ status: 200,
    body: { data: input.map((text, index) => ({ index, embedding: [...conceptVector(text)].map((value) => value * 3) })).reverse() } });
  const server = createServer(async (request: IncomingMessage, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw) as { model: string; input: string[] };
    seen.push({ body, auth: request.headers.authorization });
    const { status, body: out } = answer(body.input);
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(out));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const embedder = new OpenAiCompatibleEmbedder({ baseUrl, model: 'nomic-embed-text', apiKey: 'k' });
    const [backend, pastry] = await embedder.embed(['backend api', 'pastry chef'], 'document');
    assert.ok(Math.abs(Math.hypot(...backend!) - 1) < 1e-6, 'normalized');
    assert.ok(backend![0]! > 0.9 && pastry![1]! > 0.9, 'answers sorted back into input order');
    assert.deepEqual(seen[0]!.body.input, ['search_document: backend api', 'search_document: pastry chef'], 'nomic task prefix');
    assert.equal(seen[0]!.auth, 'Bearer k');
    await embedder.embed(['backend'], 'query');
    assert.deepEqual(seen[1]!.body.input, ['search_query: backend']);

    answer = () => ({ status: 500, body: {} });
    await assert.rejects(embedder.embed(['x'], 'query'), /HTTP 500/);
    answer = () => ({ status: 200, body: { data: [] } });
    await assert.rejects(embedder.embed(['x'], 'query'), /wrong number of vectors/);
    answer = () => ({ status: 200, body: { data: [{ index: 0, embedding: ['a'] }] } });
    await assert.rejects(embedder.embed(['x'], 'query'), /not a list of numbers/);
  } finally { server.close(); }
  await assert.rejects(new OpenAiCompatibleEmbedder({ baseUrl: 'http://127.0.0.1:9/v1', model: 'm' }).embed(['x'], 'query'), /did not answer/);
});

test('embedding pass: newest first in batches, changed postings again, closed jobs pruned, another model rebuilds everything', async () => {
  const { store } = seed([['j1', 'Backend Engineer', 'APIs'], ['j2', 'Pastry Chef', 'Bread'], ['j3', 'Data Analyst', 'SQL'], ['j4', 'Old', 'x', 'Remote', 0]]);
  const index = VectorIndex.open(store);
  const embedder = new ConceptEmbedder();
  assert.equal(await embedWaitingJobs(index, embedder, { batch: 2 }), 2);
  assert.deepEqual(embedder.calls[0], [jobText({ title: 'Backend Engineer', company: 'Acme', description: 'APIs' }), jobText({ title: 'Pastry Chef', company: 'Acme', description: 'Bread' })]);
  assert.equal(await embedWaitingJobs(index, embedder, { batch: 2 }), 1);
  assert.equal(await embedWaitingJobs(index, embedder, { batch: 2 }), 0, 'inactive jobs are never embedded');
  assert.deepEqual(await index.counts(), { embedded: 3, waiting: 0, model: 'concepts-v1' });

  store.db.prepare("UPDATE jobs SET content_hash='changed', description='Kitchen' WHERE id='j1'").run();
  assert.deepEqual((await index.waiting(10)).map((job) => job.id), ['j1']);
  await embedWaitingJobs(index, embedder);
  assert.equal((await index.nearest(conceptVector('kitchen'), 1))[0]!.jobId, 'j2', 'j1 still ties, but nearest order is stable');

  store.db.prepare("UPDATE jobs SET active=0 WHERE id='j3'").run();
  assert.equal(await index.prune(), 1);
  assert.deepEqual((await index.nearest(conceptVector('data analyst'), 5)).map((item) => item.jobId).includes('j3'), false);

  await embedWaitingJobs(index, new ConceptEmbedder('concepts-v2'));
  const counts = await index.counts();
  assert.equal(counts.model, 'concepts-v2');
  assert.equal(counts.embedded, 2, 'all vectors of the old model removed, re-embedded with the new one');
});

test('similar jobs: close in meaning, not already found by the words, every filter applied, a failing model not cached', async () => {
  const { store, persistence } = seed([
    ['backend', 'Backend Engineer', 'Build APIs and services.', 'Remote'],
    ['serverside', 'Server-side Developer', 'Node.js services.', 'Remote'],
    ['pastry', 'Pastry Chef', 'Baking bread in our kitchen.', 'Remote'],
    ['berlin', 'Platform Engineer', 'APIs and services.', 'Berlin'],
    ['copy', 'Backend Engineer', 'Build APIs and services.', 'Remote', 1, 'aggregator'],
  ]);
  const index = VectorIndex.open(store);
  const embedder = new ConceptEmbedder();
  while (await embedWaitingJobs(index, embedder)) { /* embed all */ }
  const similar = new SimilarJobs(index, { embedder, minSimilarity: 0.5, maxSimilar: 10 }, persistence);

  // "server-side" already finds "Backend Engineer" by words (title groups); "api services" appears in no job as written.
  assert.deepEqual((await persistence.listJobs(search('api services'))).rows, [], 'the words alone find nothing');
  const found = await similar.find(search('api services'));
  assert.deepEqual(found.map((job) => job.id).sort(), ['backend', 'berlin', 'serverside'], 'same meaning, other words; the aggregator copy is hidden');
  assert.ok(found.every((job) => job.similarity >= 0.5 && job.similarity <= 1));
  assert.ok(!found.some((job) => job.id === 'pastry'), 'unrelated jobs stay below the floor');

  assert.deepEqual((await persistence.listJobs(search('node.js services'))).rows.map((row) => row.id), ['serverside']);
  assert.deepEqual((await similar.find(search('node.js services'))).map((job) => job.id).sort(), ['backend', 'berlin'], 'a job the words found is not listed again');
  assert.deepEqual((await similar.find(search('api services', { location: 'berlin' }))).map((job) => job.id), ['berlin'], 'location filter applies');
  assert.deepEqual((await similar.find(search('api services', { exclude: ['platform'] }))).map((job) => job.id).sort(), ['backend', 'serverside'], 'excluded words apply');
  assert.deepEqual(await similar.find(search('api services', { offset: 20 })), [], 'first page only');
  assert.deepEqual(await similar.find(search('')), []);
  assert.equal((await similar.find(search('api services', { workMode: 'ONSITE' }))).length, 0, 'work mode applies');

  store.db.prepare("UPDATE jobs SET active=0 WHERE id='berlin'").run();
  assert.ok(!(await similar.find(search('apis services'))).some((job) => job.id === 'berlin'), 'a closed job is never shown, even before its vector is pruned');

  const before = embedder.calls.length;
  await similar.find(search('API services'));
  assert.equal(embedder.calls.length, before, 'the search vector is cached (case-insensitive)');
  embedder.failNext = true;
  await assert.rejects(similar.find(search('pastry kitchen')), EmbeddingError);
  assert.ok((await similar.find(search('pastry kitchen'))).length >= 0, 'a failure is not cached: the next request embeds again');
  assert.equal(embedder.calls.at(-1)?.[0], 'pastry kitchen');
});

test('match reasons say which words were found, and where', () => {
  const job = { title: 'Senior Node.js Developer', company: 'Acme', description: 'We run Kubernetes and PostgreSQL.' };
  assert.deepEqual(wordMatchReason(job, 'node.js'), { term: 'node.js', field: 'title', via: 'SEARCH' });
  assert.deepEqual(wordMatchReason(job, 'k8s'), { term: 'kubernetes', field: 'description', via: 'SPELLING' });
  assert.deepEqual(wordMatchReason(job, 'backend'), { term: 'node.js developer', field: 'title', via: 'TITLE' });
  assert.deepEqual(wordMatchReason(job, 'acme'), { term: 'acme', field: 'company', via: 'SEARCH' });
  assert.equal(wordMatchReason(job, 'pastry'), null);
  assert.equal(wordMatchReason(job, ''), null);
});

test('hybrid search turned off again: the vector table stays, and account export and deletion still work without sqlite-vec', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'jobpilot-vectors-off-')), 'db.sqlite');
  const on = new SqliteStore(path);
  await VectorIndex.open(on).prepare('m', 4);
  on.close();
  const store = new SqliteStore(path); // a new process, extension not loaded
  const { userId } = await new AuthService(store).register('ada@example.com', 'correct horse battery staple');
  const { tenantId } = (await store.queryOne<{ tenantId: string }>('SELECT tenant_id AS "tenantId" FROM users WHERE id = $1', [userId]))!;
  const account = new AccountDataService(store, { answers: async () => [], readCv: () => null, removeCv: () => {}, cancelBilling: async () => {} });
  assert.equal((await account.export(userId, tenantId)).format, 'jobpilot-account-export');
  assert.ok(await account.delete(userId, tenantId) > 0);
  assert.equal(await store.queryOne('SELECT 1 FROM users WHERE id = $1', [userId]), undefined);
  store.close();
});

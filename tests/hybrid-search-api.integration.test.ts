import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { OpenAiCompatibleEmbedder } from '../packages/vector-search/src/embedder.ts';
import { embedWaitingJobs, VectorIndex } from '../packages/vector-search/src/vector-index.ts';
import { signUp, startApi } from './support/start-api.ts';
import { conceptVector } from './support/concept-embeddings.ts';

/** Answers like Ollama's /v1/embeddings, with the stand-in model. `down` makes it fail like a stopped server. */
async function fakeOllama() {
  const state = { down: false, requests: 0 };
  const server = createServer(async (request: IncomingMessage, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    state.requests += 1;
    if (state.down || request.url !== '/v1/embeddings') return response.writeHead(503).end();
    const { input } = JSON.parse(raw) as { input: string[] };
    const data = input.map((text, index) => ({ index, embedding: [...conceptVector(text.replace(/^search_(query|document): /, ''))] }));
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { state, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, close: () => server.close() };
}

test('the jobs API returns word matches with their reason, then similar jobs; a stopped model never breaks the word results', async () => {
  const ollama = await fakeOllama();
  const dbPath = join(mkdtempSync(join(tmpdir(), 'jobpilot-hybrid-')), 'jobpilot.sqlite');
  const env = { JOBPILOT_DB_PATH: dbPath, JOBPILOT_VECTOR_SEARCH: 'openai-compatible', JOBPILOT_EMBEDDING_BASE_URL: ollama.baseUrl, JOBPILOT_EMBEDDING_MODEL: 'nomic-embed-text' };
  const api = await startApi(env);
  try {
    // Jobs as the collector writes them, then the worker's embedding pass, against the same database file.
    const store = new SqliteStore(dbPath);
    const now = '2026-12-26T10:00:00.000Z';
    store.db.prepare(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at)
      VALUES ('employer','Employer','https://example.com/feed','Public API','Employer','["example.com"]',1,?,?)`).run(now, now);
    const insert = store.db.prepare(`INSERT INTO jobs(id,source_id,external_id,title,company,location,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key)
      VALUES(?,'employer',?,?,'Acme','Remote',?,?,?,?,?,?,?,?)`);
    for (const [id, title, description] of [['words', 'Node.js Services Engineer', 'Node.js services.'], ['meaning', 'Backend Engineer', 'Build APIs.'], ['other', 'Pastry Chef', 'Baking bread.']]) {
      insert.run(id, id, title, description, `https://example.com/${id}`, `https://example.com/${id}`, now, now, now, `h-${id}`, `acme|${title}`.toLowerCase());
    }
    const index = VectorIndex.open(store);
    while (await embedWaitingJobs(index, new OpenAiCompatibleEmbedder({ baseUrl: ollama.baseUrl, model: 'nomic-embed-text' }))) { /* all */ }
    assert.deepEqual(await index.counts(), { embedded: 3, waiting: 0, model: 'nomic-embed-text' });
    store.close();
    const headers = { cookie: await signUp(api.base, 'hybrid@example.com') };

    const response = await fetch(`${api.base}/api/v1/jobs?query=${encodeURIComponent('node.js services')}`, { headers });
    assert.equal(response.status, 200);
    const body = await response.json() as { data: Array<{ id: string; matchReason: unknown }>; similar: Array<{ id: string; similarity: number }>; similarStatus: string };
    assert.deepEqual(body.data.map((job) => job.id), ['words']);
    assert.deepEqual(body.data[0]!.matchReason, { term: 'node.js services', field: 'title', via: 'SEARCH' });
    assert.equal(body.similarStatus, 'OK');
    assert.deepEqual(body.similar.map((job) => job.id), ['meaning'], 'close in meaning, not the word match again, not the pastry job');
    assert.ok(body.similar[0]!.similarity >= 0.5);

    const page2 = await (await fetch(`${api.base}/api/v1/jobs?query=node.js&offset=20`, { headers })).json() as Record<string, unknown>;
    assert.equal(page2.similar, undefined, 'later pages carry no similar list');

    ollama.state.down = true;
    const down = await (await fetch(`${api.base}/api/v1/jobs?query=${encodeURIComponent('api engineer')}`, { headers })).json() as { data: unknown[]; similar: unknown[]; similarStatus: string };
    assert.equal(down.similarStatus, 'UNAVAILABLE');
    assert.deepEqual(down.similar, []);
    assert.ok(Array.isArray(down.data), 'word results still returned');
  } finally {
    api.stop();
    ollama.close();
  }
});

test('with hybrid search off, the jobs API is unchanged apart from the match reason', async () => {
  const api = await startApi();
  try {
    const response = await fetch(`${api.base}/api/v1/jobs?query=backend`, { headers: { cookie: await signUp(api.base, 'off@example.com') } });
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, unknown>;
    assert.ok(Array.isArray(body.data));
    assert.equal('similar' in body, false);
    assert.equal('similarStatus' in body, false);
  } finally { api.stop(); }
});

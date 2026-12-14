import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { signUp, startApi } from './support/start-api.ts';

const GOOD_KEY = 'sk-mock-ada-0123456789abcdWXYZ';

/** A local OpenAI-style provider the operator "added" through JOBPILOT_OWN_AI_EXTRA_PROVIDERS. */
async function mockProvider() {
  const calls: Array<{ auth: string | undefined; purpose: string | undefined }> = [];
  let revoked = false;
  const server = createServer(async (request: IncomingMessage, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw || '{}') as { response_format?: { json_schema?: { name?: string } } };
    const purpose = body.response_format?.json_schema?.name;
    calls.push({ auth: request.headers.authorization, purpose });
    response.setHeader('content-type', 'application/json');
    if (request.url !== '/v1/chat/completions' || request.headers.authorization !== `Bearer ${GOOD_KEY}` || revoked) {
      response.statusCode = 401; return response.end('{"error":{"message":"bad key"}}');
    }
    // The connection check gets its structured answer; real work gets an outage, so the app's fallbacks answer.
    if (purpose !== 'page_kind') { response.statusCode = 503; return response.end('{}'); }
    response.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { calls, url: `http://127.0.0.1:${port}/v1`, revoke: () => { revoked = true; }, close: () => server.close() };
}

test('own AI key: saved only after a working test, never shown again, used for the owner only, refused to tokens', async (t) => {
  const provider = await mockProvider();
  t.after(() => provider.close());
  const api = await startApi({
    JOBPILOT_OWN_AI_KEYS: 'true', JOBPILOT_DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    JOBPILOT_OWN_AI_EXTRA_PROVIDERS: `mock|Mock AI|${provider.url}`, JOBPILOT_LLM_PROVIDER: '',
  });
  t.after(() => api.stop());
  const ada = await signUp(api.base, 'own-ai-ada@example.com');
  const bo = await signUp(api.base, 'own-ai-bo@example.com');
  const call = (cookie: string, method: string, path: string, body?: unknown) => fetch(`${api.base}${path}`, { method,
    headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const save = (cookie: string, body: Record<string, unknown>) => call(cookie, 'PUT', '/api/v1/own-ai', { provider: 'mock', model: 'mock-model', acceptDataUse: true, ...body });

  const initial = await call(ada, 'GET', '/api/v1/own-ai');
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('cache-control'), 'private, no-store');
  const view = (await initial.json() as { data: { available: boolean; key: unknown; providers: Array<{ id: string }> } }).data;
  assert.equal(view.available, true);
  assert.equal(view.key, null);
  assert.deepEqual(view.providers.map((item) => item.id), ['openai', 'gemini', 'groq', 'openrouter', 'mock']);

  assert.equal((await save(ada, { apiKey: GOOD_KEY, acceptDataUse: false })).status, 400);
  assert.equal((await save(ada, { apiKey: GOOD_KEY, provider: 'http://127.0.0.1:1/v1' })).status, 400, 'no free-form endpoints');
  const wrong = await save(ada, { apiKey: 'sk-mock-wrong-0123456789abcd' });
  assert.equal(wrong.status, 422);
  assert.equal((await wrong.json() as { error: { code: string } }).error.code, 'KEY_REJECTED');

  const saved = await save(ada, { apiKey: GOOD_KEY });
  assert.equal(saved.status, 200);
  const savedText = await saved.text();
  assert.ok(!savedText.includes(GOOD_KEY), 'the key is never sent back');
  assert.match(savedText, /"keyEnding":"WXYZ"/);
  const db = new DatabaseSync(api.dbPath);
  try {
    const row = db.prepare('SELECT api_key_enc AS enc FROM own_ai_keys').get() as { enc: string };
    assert.ok(row.enc.startsWith('enc:v1:') && !row.enc.includes(GOOD_KEY));
  } finally { db.close(); }
  assert.equal((await (await call(bo, 'GET', '/api/v1/own-ai')).json() as { data: { key: unknown } }).data.key, null, "Bo cannot see Ada's key");
  assert.equal((await call(bo, 'DELETE', '/api/v1/own-ai')).status, 404, "Bo cannot remove Ada's key");

  // Ada's AI work goes to her provider with her key; Bo (no key, no platform model) gets the rules fallback.
  const before = provider.calls.length;
  const askChat = async (cookie: string) => {
    const chat = (await (await call(cookie, 'POST', '/api/v1/search-chats', {})).json() as { data: { id: string } }).data;
    const turn = await call(cookie, 'POST', `/api/v1/search-chats/${chat.id}/messages`, { message: 'remote full-stack roles' });
    assert.equal(turn.status, 200);
  };
  await askChat(ada);
  const used = provider.calls.slice(before);
  assert.deepEqual(used.map((item) => [item.auth, item.purpose]), [[`Bearer ${GOOD_KEY}`, 'search_chat']]);
  await askChat(bo);
  assert.equal(provider.calls.length, before + 1, "Bo's chat never reaches Ada's provider");

  // Tokens never reach these routes: a personal access token, and an extension-style bearer.
  const pat = (await (await call(ada, 'POST', '/api/v1/api-tokens', { name: 'Assistant', scopes: ['jobs:read', 'applications:read', 'applications:write'] })).json() as { data: { token: string } }).data.token;
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const response = await fetch(`${api.base}/api/v1/own-ai`, { method, headers: { authorization: `Bearer ${pat}`, 'content-type': 'application/json' },
      body: method === 'PUT' ? JSON.stringify({ provider: 'mock', model: 'x', apiKey: GOOD_KEY, acceptDataUse: true }) : undefined });
    assert.equal(response.status, 403, `${method} with a personal access token`);
  }
  assert.equal((await fetch(`${api.base}/api/v1/own-ai`, { method: 'PUT', headers: { cookie: ada, origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'mock', model: 'x', apiKey: GOOD_KEY, acceptDataUse: true }) })).status, 403, 'cross-site writes are refused');

  // The provider revokes the key: the next call marks it REJECTED and Ada falls back (here: rules, no platform model).
  provider.revoke();
  await askChat(ada);
  const rejected = (await (await call(ada, 'GET', '/api/v1/own-ai')).json() as { data: { key: { status: string } } }).data.key;
  assert.equal(rejected.status, 'REJECTED');
  const afterReject = provider.calls.length;
  await askChat(ada);
  assert.equal(provider.calls.length, afterReject, 'a rejected key is not tried again');

  const removed = await call(ada, 'DELETE', '/api/v1/own-ai');
  assert.equal(removed.status, 200);
  assert.equal((await removed.json() as { data: { key: unknown } }).data.key, null);
});

test('own AI key: switched off, the routes say so and nothing is stored', async (t) => {
  const api = await startApi({ JOBPILOT_OWN_AI_KEYS: '', JOBPILOT_DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') });
  t.after(() => api.stop());
  const ada = await signUp(api.base, 'own-ai-off@example.com');
  const headers = { cookie: ada, origin: api.base, 'content-type': 'application/json' };
  const view = (await (await fetch(`${api.base}/api/v1/own-ai`, { headers })).json() as { data: { available: boolean; providers: unknown[] } }).data;
  assert.deepEqual([view.available, view.providers.length], [false, 0]);
  const saved = await fetch(`${api.base}/api/v1/own-ai`, { method: 'PUT', headers,
    body: JSON.stringify({ provider: 'openai', model: 'gpt-4.1-mini', apiKey: 'sk-0123456789abcdefghij', acceptDataUse: true }) });
  assert.equal(saved.status, 409);
});

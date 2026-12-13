import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { signUp, startApi } from './support/start-api.ts';
import { apiTokenAllows } from '../apps/api/src/http/api-token-scopes.ts';

const BOT_TOKEN = '123456789:AAEhBP0av18Ilaqwerty-ZZpQx_1234567890';
const SECRET = 'a1'.repeat(32);

test('personal access tokens reach only the request API and job search, and stop working when revoked', async (t) => {
  const api = await startApi();
  t.after(() => api.stop());
  const ada = await signUp(api.base, 'pat-ada@example.com');
  const session = (method: string, path: string, body?: unknown) => fetch(`${api.base}${path}`, { method,
    headers: { cookie: ada, origin: api.base, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const withToken = (token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`${api.base}${path}`, { method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

  assert.equal((await session('POST', '/api/v1/api-tokens', { name: '', scopes: ['jobs:read'] })).status, 400);
  assert.equal((await session('POST', '/api/v1/api-tokens', { name: 'x', scopes: ['admin'] })).status, 400);
  const created = await session('POST', '/api/v1/api-tokens', { name: 'Claude Desktop', scopes: ['jobs:read', 'applications:read', 'applications:write'], expiresInDays: 30 });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const { data: issued } = await created.json() as { data: { id: string; token: string } };
  assert.match(issued.token, /^jp_pat_[A-Za-z0-9_-]{43}$/);
  const listed = await (await session('GET', '/api/v1/api-tokens')).text();
  assert.ok(!listed.includes(issued.token), 'the token is shown once');
  const db = new DatabaseSync(api.dbPath);
  try {
    const row = db.prepare('SELECT token_hash AS hash FROM api_tokens WHERE id=?').get(issued.id) as { hash: string };
    assert.notEqual(row.hash, issued.token);
  } finally { db.close(); }

  assert.equal((await withToken(issued.token, 'GET', '/api/v1/jobs?limit=1')).status, 200);
  const remote = await withToken(issued.token, 'POST', '/api/v1/remote-apply/requests', { url: 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b' });
  assert.equal(remote.status, 202);
  const request = (await remote.json() as { data: { id: string; state: string; channel: string } }).data;
  assert.deepEqual([request.state, request.channel], ['RECEIVED', 'mcp']);
  const viewed = await withToken(issued.token, 'GET', `/api/v1/remote-apply/requests/${request.id}`);
  assert.equal(viewed.status, 200);
  assert.equal((await viewed.json() as { data: { canApprove: boolean } }).data.canApprove, false);
  assert.equal((await withToken(issued.token, 'POST', `/api/v1/remote-apply/requests/${request.id}/approve`, {})).status, 403, 'an assistant can never approve');
  assert.equal((await session('POST', `/api/v1/remote-apply/requests/${request.id}/approve`, {})).status, 409, 'the user can, once there is a review');
  assert.equal((await withToken(issued.token, 'POST', '/api/v1/remote-apply/requests', { url: 'http://insecure.example/job' })).status, 400);

  // Everything else is out of reach, including making more tokens and the user's data.
  for (const [method, path] of [['GET', '/api/v1/account/export'], ['GET', '/api/v1/profile/facts'], ['POST', '/api/v1/api-tokens'], ['GET', '/api/v1/api-tokens'],
    ['POST', '/api/v1/telegram/link-code'], ['GET', '/api/v1/auth/me'], ['DELETE', '/api/v1/account'], ['GET', '/api/v1/admin/status']] as const) {
    const response = await withToken(issued.token, method, path, method === 'GET' ? undefined : {});
    assert.ok([401, 403].includes(response.status), `${method} ${path} → ${response.status}`);
  }
  assert.equal((await withToken(issued.token, 'GET', '/api/v1/remote-apply/requests', undefined, { origin: 'https://evil.example' })).status, 403, 'not from a web page');

  const readOnly = (await (await session('POST', '/api/v1/api-tokens', { name: 'Read only', scopes: ['applications:read'] })).json() as { data: { token: string } }).data.token;
  assert.equal((await withToken(readOnly, 'GET', '/api/v1/remote-apply/requests')).status, 200);
  assert.equal((await withToken(readOnly, 'POST', '/api/v1/remote-apply/requests', { url: 'https://jobs.lever.co/acme/2' })).status, 403);
  assert.equal((await withToken(readOnly, 'GET', '/api/v1/jobs')).status, 403);

  const agents = (await (await session('GET', '/api/v1/agents')).json() as { data: Array<{ id: string; lastRun: { summary: string } | null }> }).data;
  assert.equal(agents.find((agent) => agent.id === 'assistant')?.lastRun?.summary, 'Sent a job link to fill');
  assert.equal((await session('PUT', '/api/v1/agents/assistant', { enabled: false })).status, 200);
  const off = await withToken(issued.token, 'GET', '/api/v1/jobs?limit=1');
  assert.equal((await off.json() as { error: { code: string } }).error.code, 'AGENT_OFF', 'the switch stops assistants at once');
  assert.equal((await session('PUT', '/api/v1/agents/assistant', { enabled: true })).status, 200);
  assert.equal((await withToken(issued.token, 'GET', '/api/v1/jobs?limit=1')).status, 200);

  assert.equal((await session('DELETE', `/api/v1/api-tokens/${issued.id}`)).status, 200);
  const revoked = await withToken(issued.token, 'GET', '/api/v1/remote-apply/requests');
  assert.equal(revoked.status, 401);
  assert.equal((await revoked.json() as { error: { code: string } }).error.code, 'TOKEN_INVALID');
  assert.equal((await withToken(`jp_pat_${'x'.repeat(43)}`, 'GET', '/api/v1/remote-apply/requests')).status, 401);
});

test('without a bot the Telegram routes say so; with one, the webhook checks its secret and stores each update once', async (t) => {
  const off = await startApi();
  t.after(() => off.stop());
  const user = await signUp(off.base, 'tg-off@example.com');
  const status = await (await fetch(`${off.base}/api/v1/telegram`, { headers: { cookie: user } })).json() as { data: { available: boolean; linked: boolean } };
  assert.deepEqual([status.data.available, status.data.linked], [false, false]);
  assert.equal((await fetch(`${off.base}/api/v1/telegram/link-code`, { method: 'POST', headers: { cookie: user, origin: off.base } })).status, 503);
  assert.equal((await fetch(`${off.base}/api/v1/telegram/webhook`, { method: 'POST', body: '{}' })).status, 404);

  const on = await startApi({ JOBPILOT_TELEGRAM_BOT_TOKEN: BOT_TOKEN, JOBPILOT_TELEGRAM_MODE: 'webhook', JOBPILOT_TELEGRAM_WEBHOOK_SECRET: SECRET,
    JOBPILOT_TELEGRAM_BOT_USERNAME: 'JobPilotTestBot' });
  t.after(() => on.stop());
  const hook = (secret: string | null, body: unknown) => fetch(`${on.base}/api/v1/telegram/webhook`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(secret ? { 'x-telegram-bot-api-secret-token': secret } : {}) }, body: JSON.stringify(body) });
  const update = { update_id: 4242, message: { message_id: 1, date: 0, chat: { id: 501, type: 'private' }, from: { id: 9 }, text: '/help' } };
  assert.equal((await hook(null, update)).status, 401);
  assert.equal((await hook('b2'.repeat(32), update)).status, 401);
  assert.equal((await hook(SECRET, update)).status, 200);
  assert.equal((await hook(SECRET, update)).status, 200, 'a retried delivery is acknowledged');
  assert.equal((await hook(SECRET, { not: 'an update' })).status, 200, 'unknown payloads are acknowledged, not stored');
  const db = new DatabaseSync(on.dbPath);
  try {
    const rows = db.prepare('SELECT update_id AS id FROM telegram_updates').all() as Array<{ id: number }>;
    assert.deepEqual(rows.map((row) => row.id), [4242]);
  } finally { db.close(); }

  const owner = await signUp(on.base, 'tg-on@example.com');
  const code = await fetch(`${on.base}/api/v1/telegram/link-code`, { method: 'POST', headers: { cookie: owner, origin: on.base } });
  assert.equal(code.status, 201);
  const { data } = await code.json() as { data: { code: string; deepLink: string } };
  assert.equal(data.deepLink, `https://t.me/JobPilotTestBot?start=${data.code}`);
  // A cross-site page cannot make link codes for a signed-in visitor.
  assert.equal((await fetch(`${on.base}/api/v1/telegram/link-code`, { method: 'POST', headers: { cookie: owner, origin: 'https://evil.example' } })).status, 403);
});

test('the token allowlist is closed by default', () => {
  const all = ['jobs:read', 'applications:read', 'applications:write'] as const;
  assert.equal(apiTokenAllows('GET', '/api/v1/jobs', all), true);
  assert.equal(apiTokenAllows('GET', '/api/v1/jobs/job-1', all), true);
  assert.equal(apiTokenAllows('POST', '/api/v1/jobs/job-1/prepare', all), false);
  assert.equal(apiTokenAllows('GET', '/api/v1/jobs/job-1/../../account/export', all), false);
  assert.equal(apiTokenAllows('POST', '/api/v1/remote-apply/requests/0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b/approve', ['applications:read']), false);
  assert.equal(apiTokenAllows('POST', '/api/v1/remote-apply/requests/0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b/approve', all), false, 'approving is never a token right');
  assert.equal(apiTokenAllows('DELETE', '/api/v1/remote-apply/requests/0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b', all), false);
  assert.equal(apiTokenAllows('GET', '/api/v1/api-tokens', all), false);
});

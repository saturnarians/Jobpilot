import test from 'node:test';
import assert from 'node:assert/strict';
import { signUp, startApi } from './support/start-api.ts';

test('search chat API: start, talk, confirm memory, save as a search; owner only; page served', async (t) => {
  const api = await startApi({ JOBPILOT_LLM_PROVIDER: '', GEMINI_API_KEY: '' });
  t.after(() => api.stop());
  const ada = await signUp(api.base, 'chat-ada@example.com');
  const ben = await signUp(api.base, 'chat-ben@example.com');
  const call = async (cookie: string, method: string, path: string, body?: unknown) => {
    const response = await fetch(`${api.base}${path}`, { method, headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const started = await call(ada, 'POST', '/api/v1/search-chats', {});
  assert.equal(started.status, 201);
  const chatId = started.body.data.id as string;
  const turn = await call(ada, 'POST', `/api/v1/search-chats/${chatId}/messages`, { message: 'Backend engineer roles in Lagos, remote, at least USD 60k, avoid crypto' });
  assert.equal(turn.status, 200, JSON.stringify(turn.body));
  assert.equal(turn.body.data.summary, 'Backend engineer · Lagos · remote · USD 60K+/year · fit 7+ · not crypto');

  assert.equal((await call(ada, 'POST', '/api/v1/search-memory', { kind: 'LOCATION', value: 'Lagos' })).status, 201);
  assert.equal((await call(ada, 'POST', '/api/v1/search-memory', { kind: 'AVOID', value: 'roles needing visa sponsorship' })).status, 400);
  assert.deepEqual((await call(ada, 'GET', '/api/v1/search-memory')).body.data.map((item: { value: string }) => item.value), ['Lagos']);
  assert.deepEqual((await call(ben, 'GET', '/api/v1/search-memory')).body.data, []);
  assert.equal((await call(ben, 'GET', `/api/v1/search-chats/${chatId}`)).status, 404);
  assert.equal((await call(ben, 'DELETE', `/api/v1/search-chats/${chatId}`)).status, 404);

  const saved = await call(ada, 'POST', `/api/v1/search-chats/${chatId}/save`, { name: 'Lagos backend' });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const searches = (await call(ada, 'GET', '/api/v1/saved-searches')).body.data;
  assert.deepEqual(searches.map((search: Record<string, unknown>) => [search.name, search.minPay, search.payCurrency, search.exclude]), [['Lagos backend', 60000, 'USD', ['crypto']]]);

  const jobs = await call(ada, 'GET', '/api/v1/jobs?minPay=60000&payCurrency=USD&exclude=crypto');
  assert.equal(jobs.status, 200);
  assert.equal((await call(ada, 'GET', '/api/v1/jobs?minPay=60000')).status, 400, 'a pay floor needs a currency');

  assert.equal((await call(ada, 'DELETE', `/api/v1/search-chats/${chatId}`)).status, 200);
  assert.deepEqual((await call(ada, 'GET', '/api/v1/search-chats')).body.data, []);
  const page = await fetch(`${api.base}/jobs/chat`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Describe the job you want/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { signUp, startApi } from './support/start-api.ts';

test('warm intro API: posting contacts, placeholder draft, edits, ownership; search off without a provider', async (t) => {
  const api = await startApi({ JOBPILOT_LLM_PROVIDER: '', GEMINI_API_KEY: '', JOBPILOT_SEARCH_PROVIDER: '', JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1', JOBPILOT_DISABLE_INSTANT_APPLY_WORKER: '0' });
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'intro@example.com');
  const headers = { cookie, origin: api.base, 'content-type': 'application/json' };
  const call = async (method: string, path: string, body?: unknown, as = headers) => {
    const response = await fetch(`${api.base}${path}`, { method, headers: as, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const intake = await call('POST', '/api/v1/instant-apply/intakes', { sourceUrl: 'https://example.com/jobs/1', consent: { processJobPage: true, policyVersion: '1' } },
    { ...headers, 'idempotency-key': 'intro-1' } as never);
  const sessionId = intake.body.data.sessionId as string;
  for (let i = 0; i < 50; i++) {
    const session = await call('GET', `/api/v1/instant-apply/sessions/${sessionId}`);
    if (session.body.data?.status === 'EXTRACTED') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const state = await call('GET', `/api/v1/instant-apply/sessions/${sessionId}`);
  assert.equal(state.body.data?.status, 'EXTRACTED', JSON.stringify(state.body).slice(0, 300));
  const base = `/api/v1/instant-apply/sessions/${sessionId}/outreach`;
  const initial = await call('GET', base);
  assert.equal(initial.status, 200);
  assert.deepEqual([initial.body.data.contacts, initial.body.data.draft, initial.body.data.searchAvailable], [[], null, false]);

  assert.equal((await call('POST', `${base}/contacts`, { from: 'search' })).status, 503, 'no search provider configured');
  assert.equal((await call('POST', `${base}/contacts`, { from: 'page', url: 'https://www.linkedin.com/in/someone' })).status, 422);
  assert.equal((await call('POST', `${base}/contacts`, { from: 'nowhere' })).status, 400);
  const posting = await call('POST', `${base}/contacts`, { from: 'posting' });
  assert.equal(posting.status, 200);

  const draft = await call('POST', `${base}/draft`, { contactId: null });
  assert.equal(draft.status, 200);
  assert.equal(draft.body.data.method, 'TEMPLATE');
  assert.match(draft.body.data.body, /^Hi \[name\],/);
  const edited = await call('PUT', `${base}/draft`, { body: 'Hi Ada, a note in my own words.' });
  assert.equal(edited.body.data.method, 'EDITED');
  const added = await call('POST', `${base}/contacts`, { from: 'manual', name: 'Ada Obi', title: 'Head of Engineering' });
  assert.equal(added.status, 201);
  assert.equal((await call('GET', base)).body.data.contacts.length, posting.body.data.added.length + 1);

  const other = await signUp(api.base, 'other@example.com');
  const theirs = await call('GET', base, undefined, { ...headers, cookie: other });
  assert.equal(theirs.status, 404, 'another user gets not found, which does not even confirm the application exists');
  assert.equal((await call('POST', `${base}/contacts`, { from: 'posting' }, { ...headers, cookie: other })).status, 404);
  assert.equal((await call('DELETE', `${base}/contacts/${added.body.data.added[0].id}`)).status, 200);
  assert.match(await (await fetch(`${api.base}/instant-apply/sessions/${sessionId}`, { headers: { cookie } })).text(), /Warm intro/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { signUp, startApi } from './support/start-api.ts';

test('dashboard: page and API for a new user, with next actions first', async (t) => {
  const api = await startApi();
  t.after(() => api.stop());

  const anonymous = await fetch(`${api.base}/api/v1/dashboard`);
  assert.equal(anonymous.status, 401);
  const page = await fetch(`${api.base}/dashboard`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Needs you/);

  const cookie = await signUp(api.base, 'lin@example.com');
  const response = await fetch(`${api.base}/api/v1/dashboard`, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.ok(response.headers.getSetCookie().some((value) => value.startsWith(`${cookie};`) && /Max-Age=60\d{4}/.test(value)), 'the same session, extended to 7 days');
  const { data } = await response.json();
  assert.equal(data.account.email, 'lin@example.com');
  assert.equal(data.account.role, 'USER');
  assert.equal(data.account.plan, 'SELF_HOSTED');
  assert.equal(data.resume.exists, false);
  assert.deepEqual(data.applications, { total: 0, byStatus: {}, recent: [] });
  assert.deepEqual(data.nextActions.map((action: { id: string }) => action.id), ['resume', 'answers']);
  assert.equal(data.nextActions[0].priority, 'high');

  // The resume action narrows to what is still missing once a resume exists.
  await fetch(`${api.base}/api/v1/resume`, { method: 'PUT', headers: { cookie, origin: api.base, 'content-type': 'application/json' },
    body: JSON.stringify({ expectedVersion: 0, resume: { basics: { name: 'Lin', email: 'lin@example.com' }, skills: [{ name: 'TypeScript' }] } }) });
  const after = (await (await fetch(`${api.base}/api/v1/dashboard`, { headers: { cookie } })).json()).data;
  assert.equal(after.resume.exists, true);
  const resumeAction = after.nextActions.find((action: { id: string }) => action.id === 'resume');
  assert.match(resumeAction.detail, /Missing: work, education/);
  assert.equal(resumeAction.priority, 'normal');
});

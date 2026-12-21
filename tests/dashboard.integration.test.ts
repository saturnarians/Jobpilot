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
  assert.deepEqual(data.applications, { total: 0, byStatus: {}, started: { last7Days: 0, previous7Days: 0 } });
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

test('"I applied" settles your own application and nobody else\'s; the dashboard counts what was started', async (t) => {
  const api = await startApi();
  t.after(() => api.stop());
  const [mine, other] = [await signUp(api.base, 'lin@example.com'), await signUp(api.base, 'nosy@example.com')];
  const call = async (cookie: string, method: string, path: string, body?: unknown) => {
    const response = await fetch(api.base + path, { method, headers: { cookie, origin: api.base, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: (await response.json()).data };
  };
  const { data: application } = await call(mine, 'POST', '/api/v1/applications', { jobTitle: 'Engineer', companyName: 'Acme' });
  assert.equal((await call(other, 'POST', `/api/v1/applications/${application.id}/applied`, {})).status, 404);
  assert.equal((await call(mine, 'GET', `/api/v1/applications/${application.id}`)).data.status, 'DRAFT');
  assert.equal((await call(mine, 'POST', `/api/v1/applications/${application.id}/applied`, {})).data.status, 'SUBMITTED');
  const { applications } = (await call(mine, 'GET', '/api/v1/dashboard')).data;
  assert.deepEqual(applications, { total: 1, byStatus: { SUBMITTED: 1 }, started: { last7Days: 1, previous7Days: 0 } });
});

test('sign in without "Remember me": the session cookie ends with the browser, and renewals keep it that way', async (t) => {
  const api = await startApi();
  t.after(() => api.stop());
  await signUp(api.base, 'brief@example.com');
  const login = await fetch(`${api.base}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: api.base },
    body: JSON.stringify({ email: 'brief@example.com', password: 'correct horse battery staple', remember: false }) });
  assert.equal(login.status, 200);
  const set = login.headers.getSetCookie();
  const session = set.find((value) => value.startsWith('jobpilot_session='))!;
  assert.doesNotMatch(session, /Max-Age/, 'no Max-Age: the browser drops it when it closes');
  assert.ok(set.some((value) => value.startsWith('jobpilot_session_only=1;')));

  const cookie = `${session.split(';')[0]}; jobpilot_session_only=1`;
  for (const renewed of [await fetch(`${api.base}/api/v1/dashboard`, { headers: { cookie } }),
    await fetch(`${api.base}/api/v1/auth/renew`, { method: 'POST', headers: { cookie, origin: api.base } })]) {
    assert.equal(renewed.status, 200);
    const again = renewed.headers.getSetCookie().find((value) => value.startsWith('jobpilot_session='))!;
    assert.doesNotMatch(again, /Max-Age/);
  }
});

/** Support access: an admin works in one lower-ranked account, for a while, on the record, without reaching what only the owner may do or see. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { signUp, startApi } from './support/start-api.ts';
import { testDb } from './support/test-db.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const PASSWORD = 'correct horse battery staple';

async function setup(t: { after(fn: () => void): void }) {
  const api = await startApi({ JOBPILOT_DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') });
  t.after(() => api.stop());
  const cookies = { boss: await signUp(api.base, 'boss@example.com'), admin: await signUp(api.base, 'admin@example.com'), ada: await signUp(api.base, 'ada@example.com') };
  const sql = async (text: string) => { const db = await testDb(api); try { await db.exec(text); } finally { await db.close(); } };
  await sql("UPDATE users SET role = 'SUPERADMIN' WHERE email = 'boss@example.com'; UPDATE users SET role = 'ADMIN' WHERE email = 'admin@example.com'");
  const call = async (cookie: string, method: string, path: string, body?: unknown, support?: string) => {
    const response = await fetch(`${api.base}${path}`, { method, headers: { cookie, origin: api.base, 'content-type': 'application/json', ...(support ? { 'x-jobpilot-support': support } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let json: any = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, text, data: json?.data, code: json?.error?.code };
  };
  const open = (cookie: string, email: string, extra: object = {}) => call(cookie, 'POST', '/api/v1/admin/support-access', { email, reason: 'Asked for help with their CV', password: PASSWORD, ...extra });
  return { api, cookies, sql, call, open };
}
const resume = (name: string) => ({ expectedVersion: 0, resume: { basics: { name } } });

test('who can open what: strictly lower roles, with a reason and the password', async (t) => {
  const { cookies, open } = await setup(t);
  assert.equal((await open(cookies.ada, 'admin@example.com')).status, 403);
  assert.equal((await open(cookies.admin, 'boss@example.com')).code, 'FORBIDDEN');
  assert.equal((await open(cookies.admin, 'admin@example.com')).code, 'FORBIDDEN');
  assert.equal((await open(cookies.boss, 'boss@example.com')).code, 'FORBIDDEN');
  assert.equal((await open(cookies.admin, 'ada@example.com', { reason: ' ' })).code, 'VALIDATION');
  assert.equal((await open(cookies.admin, 'ada@example.com', { password: 'wrong password here' })).code, 'AUTH_INVALID');
  assert.equal((await open(cookies.admin, 'ada@example.com')).status, 201);
  assert.equal((await open(cookies.boss, 'admin@example.com')).status, 201);
});

test('reads and writes go to the user, are recorded, and the user can see the visit', async (t) => {
  const { cookies, call, open } = await setup(t);
  const { id } = (await open(cookies.admin, 'ada@example.com')).data;
  assert.equal((await call(cookies.admin, 'PUT', '/api/v1/resume', resume('Ada Fixed'), id)).status, 200);
  assert.equal((await call(cookies.ada, 'GET', '/api/v1/resume')).data.resume.basics.name, 'Ada Fixed');
  assert.equal((await call(cookies.admin, 'GET', '/api/v1/resume')).data, null, 'without the header the admin is in their own account');
  const dashboard = (await call(cookies.admin, 'GET', '/api/v1/dashboard', undefined, id)).data;
  assert.deepEqual([dashboard.account.email, dashboard.account.role], ['ada@example.com', 'USER']);

  const log = (await call(cookies.admin, 'GET', '/api/v1/admin/audit-log')).data as Array<{ action: string; details: Record<string, string> }>;
  assert.deepEqual(log.map((entry) => entry.action), ['support.change', 'support.open']);
  assert.equal(log[0].details.request, 'PUT /api/v1/resume');
  const visits = (await call(cookies.ada, 'GET', '/api/v1/account/support-access')).data;
  assert.equal(visits[0].reason, 'Asked for help with their CV');
});

test('access ends by leaving, by time, by a role change, and belongs to one session; nothing falls back to the admin account', async (t) => {
  const { api, cookies, sql, call, open } = await setup(t);
  const ended = async (id: string, cookie = cookies.admin) => {
    assert.equal((await call(cookie, 'PUT', '/api/v1/resume', resume('Stray'), id)).code, 'SUPPORT_ENDED');
    assert.equal((await call(cookie, 'GET', '/api/v1/resume')).data, null, 'nothing landed in the admin account');
  };
  let { id } = (await open(cookies.admin, 'ada@example.com')).data;
  await ended(id, cookies.boss); // another person's grant
  assert.equal((await call(cookies.admin, 'DELETE', `/api/v1/admin/support-access/${id}`)).status, 200);
  await ended(id);
  ({ id } = (await open(cookies.admin, 'ada@example.com')).data);
  await sql(`UPDATE support_access SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = '${id}'`);
  await ended(id);
  ({ id } = (await open(cookies.admin, 'ada@example.com')).data);
  await sql("UPDATE users SET role = 'ADMIN' WHERE email = 'ada@example.com'");
  await ended(id);
  await sql("UPDATE users SET role = 'USER' WHERE email IN ('ada@example.com', 'admin@example.com')");
  await ended(id);
  assert.equal((await fetch(`${api.base}/api/v1/resume`, { headers: { 'x-jobpilot-support': id } })).status, 401, 'signed out');
});

test('only the owner can consent, pay, export, close the account or submit; admin routes stay closed', async (t) => {
  const { cookies, call, open } = await setup(t);
  for (const [cookie, label] of [[cookies.admin, 'admin'], [cookies.boss, 'superadmin']] as const) {
    const { id } = (await open(cookie, 'ada@example.com')).data;
    const some = '00000000-0000-4000-8000-000000000000';
    for (const [method, path] of [['GET', '/api/v1/account/export'], ['POST', '/api/v1/account/delete'], ['POST', '/api/v1/billing/checkout'], ['POST', '/api/v1/billing/cancel'],
      ['PATCH', '/api/v1/execution-preference'], ['POST', '/api/v1/execution-consents'], ['PATCH', '/api/v1/generation-preference'], ['PUT', `/api/v1/saved-searches/${some}/automation`],
      ['POST', `/api/v1/instant-apply/sessions/${some}/generation-consent`], ['POST', `/api/v1/instant-apply/sessions/${some}/quick-fill`],
      ['GET', `/api/v1/instant-apply/sessions/${some}/prefill-rehearsals/${some}/screenshot`], ['POST', `/api/v1/remote-apply/requests/${some}/approve`], ['GET', `/api/v1/remote-apply/requests/${some}/screenshot`],
      ['POST', '/api/v1/api-tokens'], ['POST', '/api/v1/telegram/link-code'], ['DELETE', '/api/v1/telegram/link'], ['GET', '/api/v1/admin/status'], ['POST', '/api/v1/extension/authorization-codes'],
      ['GET', '/api/v1/own-ai'], ['PUT', '/api/v1/own-ai'], ['DELETE', '/api/v1/own-ai']]) {
      assert.equal((await call(cookie, method, path, method === 'GET' ? undefined : {}, id)).code, 'SUPPORT_NOT_ALLOWED', `${label}: ${method} ${path}`);
    }
  }
});

test('sensitive answers: hidden from admins and locked, open to superadmins and recorded', async (t) => {
  const { cookies, call, open } = await setup(t);
  const save = (body: object) => call(cookies.ada, 'PUT', '/api/v1/application-answers', body);
  const gender = (await save({ category: 'EEO_GENDER', answer: 'secret-gender' })).data;
  const salary = (await save({ question: 'What is your expected salary?', answer: 'secret-salary' })).data;
  await save({ question: 'Why do you want to work here?', answer: 'open-answer' });

  const admin = (await open(cookies.admin, 'ada@example.com')).data.id;
  const seen = await call(cookies.admin, 'GET', '/api/v1/application-answers', undefined, admin);
  assert.ok(!seen.text.includes('secret-') && seen.text.includes('open-answer'));
  assert.equal(seen.data.filter((answer: { hidden?: boolean }) => answer.hidden).length, 2, 'the admin sees that they exist');
  for (const body of [{ category: 'EEO_GENDER', answer: 'changed' }, { question: 'Expected salary, please', answer: 'changed' }]) {
    assert.equal((await call(cookies.admin, 'PUT', '/api/v1/application-answers', body, admin)).code, 'SUPPORT_NOT_ALLOWED');
  }
  for (const { id } of [gender, salary]) assert.equal((await call(cookies.admin, 'DELETE', `/api/v1/application-answers/${id}`, undefined, admin)).code, 'SUPPORT_NOT_ALLOWED');

  const boss = (await open(cookies.boss, 'ada@example.com')).data.id;
  assert.ok((await call(cookies.boss, 'GET', '/api/v1/application-answers', undefined, boss)).text.includes('secret-gender'));
  assert.equal((await call(cookies.boss, 'PUT', '/api/v1/application-answers', { category: 'EEO_GENDER', answer: 'corrected' }, boss)).status, 200);
  const log = await call(cookies.boss, 'GET', '/api/v1/admin/audit-log');
  assert.ok(log.data.some((entry: { action: string }) => entry.action === 'support.sensitive.read'));
  assert.ok(!log.text.includes('secret-') && !log.text.includes('corrected'), 'the log never holds the answers');
});

test('Chrome: the tab works as the user under a banner, another tab stays the admin, leaving returns to /admin', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  const { api, cookies, call } = await setup(t);
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const [name, value] = cookies.admin.split('=') as [string, string];
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  await page.goto(`${api.base}/admin/accounts`);
  await page.fill('#support-email', 'ada@example.com');
  await page.fill('#support-reason', 'Asked for help');
  await page.fill('#support-proof', PASSWORD);
  await page.click('#support-form button');
  await page.waitForURL(`${api.base}/dashboard`);
  await page.waitForSelector('#content-body:not([hidden])');
  assert.match(await page.innerText('.support-bar'), /ada@example\.com/);
  assert.match(await page.innerText('#intro'), /ada@example\.com/);
  // Turning an agent off here changes Ada's setting.
  await page.goto(`${api.base}/automation/agents`);
  await page.click('button[aria-label="Turn off Match coach"]');
  await page.waitForSelector('button[aria-label="Turn on Match coach"]');
  assert.equal((await call(cookies.ada, 'GET', '/api/v1/agents')).data.find((agent: { id: string }) => agent.id === 'coach').enabled, false);

  const other = await context.newPage();
  await other.goto(`${api.base}/dashboard`);
  await other.waitForSelector('#content-body:not([hidden])');
  assert.match(await other.innerText('#intro'), /admin@example\.com/);
  assert.equal(await other.locator('.support-bar').count(), 0);

  await page.click('.support-bar button');
  await page.waitForURL(`${api.base}/admin`);
  assert.equal(await page.locator('.support-bar').count(), 0);
  const ada = await (await browser.newContext()).newPage();
  const [userCookie, userValue] = cookies.ada.split('=') as [string, string];
  await ada.context().addCookies([{ name: userCookie, value: userValue, url: api.base }]);
  await ada.goto(`${api.base}/account/data`);
  await ada.waitForFunction(() => document.getElementById('visits')!.textContent!.includes('Asked for help'));
  assert.deepEqual(problems, []);
});

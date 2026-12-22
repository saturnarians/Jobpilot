import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { signUp, startApi } from './support/start-api.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));

test('/admin: the pages are shells; only admins get their data', async (t) => {
  const api = await startApi({});
  t.after(() => api.stop());
  const user = await signUp(api.base, 'user@example.com');
  const admin = await signUp(api.base, 'admin@example.com');
  const db = new DatabaseSync(api.dbPath);
  db.prepare("UPDATE users SET role = 'ADMIN' WHERE email = 'admin@example.com'").run();
  db.close();

  for (const [path, headings] of [['', ['Modules']], ['/queues', ['Queues', 'Background processes']], ['/users', ['Users and retention', 'Retention by signup week']], ['/results', ['Matches per user', 'Form filling']],
    ['/sources', ['Job sources']], ['/agents', ['Allow or block an agent']], ['/accounts', ['Open an account', 'Admins']], ['/audit', ['Audit log']]] as const) {
    const page = await fetch(`${api.base}/admin${path}`, { headers: { cookie: user } });
    assert.equal(page.status, 200, path);
    const html = await page.text();
    for (const heading of headings) assert.ok(html.includes(heading), heading);
    assert.ok(!html.includes('user@example.com'), 'the page itself carries no data');
    assert.ok(!html.includes('innerHTML'), 'everything is built as text nodes');
  }

  const reports = ['/api/v1/admin/status', '/api/v1/admin/retention?weeks=8', '/api/v1/admin/matches?days=7', '/api/v1/admin/accuracy?days=30', '/api/v1/admin/job-sources/health', '/api/v1/admin/audit-log?limit=500'];
  for (const path of reports) {
    assert.equal((await fetch(`${api.base}${path}`, { headers: { cookie: user } })).status, 403, `user: ${path}`);
    const response = await fetch(`${api.base}${path}`, { headers: { cookie: admin } });
    assert.ok([200, 503].includes(response.status), `admin: ${path} ${response.status}`); // status is 503 while the worker isn't running
    assert.ok((await response.json()).data, path);
  }
  const dashboard = await (await fetch(`${api.base}/dashboard`, { headers: { cookie: admin } })).text();
  assert.match(dashboard, /<a href="\/admin">.*?Admin<\/a>/);
});

test('the admin pages in Chrome: reports, agent switch, audit log, old links, and nothing for other people', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  const api = await startApi({});
  t.after(() => api.stop());
  const cookies = { admin: await signUp(api.base, 'admin@example.com'), user: await signUp(api.base, 'user@example.com') };
  const db = new DatabaseSync(api.dbPath);
  db.prepare("UPDATE users SET role = 'ADMIN' WHERE email = 'admin@example.com'").run();
  const now = new Date().toISOString();
  for (const [id, status] of [['Good board', 'OK'], ['Broken board', 'FETCH_FAILED']]) db.prepare(`INSERT INTO job_sources (id, name, feed_url, permission_basis, attribution, allowed_hosts_json, enabled, last_status, last_fetched_at, created_at, updated_at)
    VALUES (?, ?, 'https://example.com', 'test', 'x', '[]', 1, ?, ?, ?, ?)`).run(id, id, status, now, now, now);
  db.close();
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const errors: string[] = [];
  const open = async (cookie: string) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const [name, value] = cookie.split('=') as [string, string];
    await context.addCookies([{ name, value, url: api.base }]);
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    return page;
  };
  const page = await open(cookies.admin);
  const visit = async (path: string) => { await page.goto(api.base + path); await page.waitForSelector('#content-body:not([hidden])'); };

  // No worker runs here, so the status report answers 503 and must still be shown.
  await visit('/admin');
  assert.match(await page.innerText('#overall'), /Down|Needs attention/);
  assert.ok(await page.locator('#components tbody tr').count() > 2);
  await visit('/admin/queues');
  assert.equal(await page.locator('#queue-table tbody tr').count(), 3);
  await visit('/admin/users');
  assert.match(await page.innerText('#user-summary'), /Accounts\s+1/);
  await visit('/admin/results');
  assert.match(await page.innerText('#matches-summary'), /Nobody has an active saved search/);
  await visit('/admin/sources');
  assert.match(await page.innerText('#intro'), /2 sources enabled, 1 not succeeding/);
  assert.match(await page.innerText('#list-table'), /Broken board/);
  assert.doesNotMatch(await page.innerText('#list-table'), /Good board/);
  await page.selectOption('#list-filter', 'ENABLED');
  assert.match(await page.innerText('#list-table'), /Good board/);

  await visit('/admin/agents');
  assert.equal(await page.getAttribute('#intro a', 'href'), '/automation/agents');
  await page.click('button[aria-label="Turn off Match coach for everyone"]');
  await page.waitForSelector('button[aria-label="Turn on Match coach for everyone"]:focus');
  await page.locator('#agent-note', { hasText: 'Match coach is off for everyone.' }).waitFor();
  await page.fill('#agent-email', 'user@example.com');
  await page.selectOption('#agent-pick', 'scorer');
  await page.click('#agent-form button[value=block]');
  await page.locator('#agent-result', { hasText: 'is blocked for user@example.com.' }).waitFor();
  await page.goto(`${api.base}/admin#audit`);
  await page.waitForURL(`${api.base}/admin/audit`);
  await page.waitForSelector('#list-table:not([hidden])');
  assert.equal(await page.locator('#list-table tbody tr').count(), 2);

  const other = await open(cookies.user);
  for (const path of ['/admin', '/admin/accounts', '/admin/audit']) {
    await other.goto(api.base + path);
    await other.locator('#failed', { hasText: 'This page is for admins' }).waitFor();
    assert.equal(await other.isVisible('#content-body'), false, path);
  }
  assert.deepEqual(errors, []);
});

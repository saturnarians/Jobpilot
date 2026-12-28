/** In Chrome: signed-out visitors get the sign-in page, and signing in lands on your dashboard with the links your role allows. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { signUp, startApi } from './support/start-api.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));

test('signed out: every app page sends you to sign in; signed in: your own dashboard', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  const { chromium } = await import('playwright');
  const api = await startApi();
  t.after(() => api.stop());
  await signUp(api.base, 'user@example.com');
  await signUp(api.base, 'admin@example.com');
  const db = new DatabaseSync(api.dbPath);
  db.prepare("UPDATE users SET role = 'ADMIN' WHERE email = 'admin@example.com'").run();
  db.close();
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());

  const signedOut = await browser.newPage();
  for (const path of ['/', '/dashboard', '/welcome', '/queue', '/applications', '/form-fills', '/automation', '/automation/agents', '/jobs', '/jobs?view=recommended', '/jobs/chat', '/resume', '/resume/experience', '/resume/skills', '/resume/cv', '/resume/check', '/resume/profiles', '/account', '/account/ai', '/account/connections', '/account/data', '/admin', '/admin/queues', '/admin/users', '/admin/results', '/admin/sources', '/admin/agents', '/admin/accounts', '/admin/audit', '/launch', '/prepare',
    '/instant-apply/sessions/00000000-0000-4000-8000-000000000000']) {
    await signedOut.goto(api.base + path).catch(() => {}); // The redirect can interrupt the first load.
    await signedOut.waitForURL((url) => url.pathname === '/login', { timeout: 5000 }).catch(() => assert.fail(`${path} stayed on ${signedOut.url()}`));
  }

  for (const [email, from, isAdmin] of [['user@example.com', '/jobs', false], ['admin@example.com', '/admin', true]] as const) {
    const page = await (await browser.newContext()).newPage();
    await page.goto(api.base + from).catch(() => {});
    await page.waitForURL((url) => url.pathname === '/login');
    await page.fill('#email', email);
    await page.fill('#password', 'correct horse battery staple');
    await page.click('#submit');
    // A new account starts with setup; admins do not.
    if (!isAdmin) { await page.waitForURL(`${api.base}/welcome`); await page.click('#skip'); }
    await page.waitForURL(`${api.base}/dashboard`);
    await page.waitForSelector('#content-body:not([hidden])');
    assert.match(await page.innerText('#intro'), new RegExp(email));
    await page.click('#menu summary');
    for (const href of ['/queue', '/applications', '/form-fills', '/jobs', '/jobs/chat', '/launch', '/prepare', '/resume', '/automation', '/account']) assert.ok(await page.locator(`#menu a[href="${href}"]`).isVisible(), href);
    if (isAdmin) await page.waitForSelector('#admin-link:not([hidden])');
    assert.equal(await page.isVisible('#admin-link'), isAdmin);
    assert.equal(await page.evaluate(async () => (await fetch('/api/v1/admin/accuracy')).status), isAdmin ? 200 : 403);

    // A failed log out says so and keeps you here; a successful one ends the session, not just the page.
    const [session] = await page.context().cookies();
    await page.route('**/api/v1/auth/logout', (route) => route.abort());
    await page.click('#log-out');
    await page.getByText('Could not log out. Try again.').waitFor();
    await page.unroute('**/api/v1/auth/logout');
    await page.click('#log-out');
    await page.waitForURL(`${api.base}/login`);
    assert.equal((await fetch(`${api.base}/api/v1/auth/me`, { headers: { cookie: `${session!.name}=${session!.value}` } })).status, 401);
  }
});

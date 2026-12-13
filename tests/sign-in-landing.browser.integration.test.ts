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
  for (const path of ['/', '/dashboard', '/jobs', '/jobs?view=recommended', '/jobs/chat', '/resume', '/account', '/admin', '/launch', '/prepare',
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
    await page.waitForURL(`${api.base}/dashboard`);
    await page.waitForSelector('#glance:not([hidden])');
    assert.match(await page.innerText('#summary'), new RegExp(email));
    for (const href of ['/jobs', '/jobs/chat', '/launch', '/prepare', '/resume', '/account']) assert.ok(await page.locator(`a[href="${href}"]`).last().isVisible(), href);
    assert.equal(await page.isVisible('#admin-link'), isAdmin);
    assert.equal(await page.evaluate(async () => (await fetch('/api/v1/admin/accuracy')).status), isAdmin ? 200 : 403);
  }
});

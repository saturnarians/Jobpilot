/** In Chrome: the dashboard pages with data, with none and when the API fails; the phone menu; and widths from 375px up. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { seedDashboard } from './support/seed-dashboard.ts';
import { signUp, startApi } from './support/start-api.ts';
import { testDb } from './support/test-db.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const skip = !chrome && 'no Chrome on this machine';
const PAGES = ['/dashboard', '/queue', '/applications', '/form-fills', '/automation', '/automation/agents'];

async function setup(t: test.TestContext, width = 1280, seeded = true) {
  const { chromium } = await import('playwright');
  const api = await startApi();
  t.after(() => api.stop());
  const [name, value] = (await signUp(api.base, 'ada@example.com')).split('=') as [string, string];
  if (seeded) { const db = await testDb(api); try { await seedDashboard(db, 'ada@example.com'); } finally { await db.close(); } }
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width, height: 812 } });
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const open = async (path: string) => { await page.goto(api.base + path); await page.waitForSelector('#content-body:not([hidden])'); };
  const rows = () => page.locator('#list-table tbody tr').count();
  return { base: api.base, page, errors, open, rows };
}

test('the overview numbers open lists that show the same number', { skip }, async (t) => {
  const { page, errors, open } = await setup(t);
  for (const id of ['kpi-fills', 'kpi-ready', 'kpi-new']) {
    await open('/dashboard');
    const shown = await page.innerText(`#${id}`);
    assert.notEqual(shown, '0');
    await page.click(`a:has(#${id})`);
    await page.waitForSelector('#content-body:not([hidden])');
    assert.match(await page.innerText('#list-count'), new RegExp(`^${shown} `), id);
  }
  assert.deepEqual(errors, []);
});

test('queue: search, pages, consent before preparing, and dismissing several at once', { skip }, async (t) => {
  const { page, errors, open, rows } = await setup(t);
  await open('/queue');
  assert.match(await page.innerText('#list-count'), /^36 jobs, page 1 of 2$/);
  assert.equal(await page.isDisabled('#bulk-dismiss'), true);
  await page.click('#list-next');
  assert.equal(await rows(), 16);
  await page.fill('#list-search', 'company 20');
  assert.equal(await rows(), 1);
  await page.reload();
  await page.waitForSelector('#content-body:not([hidden])');
  assert.equal(await rows(), 1, 'the search is in the address');
  await page.fill('#list-search', 'no such job');
  assert.equal(await page.isVisible('#list-empty'), true);
  await page.click('#list-clear');

  // The first press only asks; changing the selection withdraws it.
  await page.check('#select-all');
  await page.click('#bulk-prepare');
  assert.match(await page.innerText('#bulk-prepare'), /I agree, prepare 20/);
  assert.match(await page.innerText('#bulk-note'), /I agree that JobPilot may retrieve/);
  await page.locator('#list-table tbody input').first().uncheck();
  assert.equal(await page.innerText('#bulk-prepare'), 'Prepare');
  await page.check('#select-all');
  await page.click('#bulk-dismiss');
  await page.locator('#bulk-note', { hasText: '20 done.' }).waitFor();
  assert.match(await page.innerText('#list-count'), /^16 jobs$/);
  assert.deepEqual(errors, []);
});

test('applications: "I applied" needs a second press and survives a reload', { skip }, async (t) => {
  const { page, errors, open, rows } = await setup(t);
  await open('/applications?status=submitted');
  const before = await rows();
  await open('/applications?q=Studio+1');
  const button = page.locator('#list-table tbody tr', { hasText: 'Studio 1' }).first().locator('button');
  await button.click();
  assert.equal(await button.innerText(), 'Confirm');
  await button.click();
  await page.locator('#applied-note', { hasText: 'as submitted' }).waitFor();
  await open('/applications?status=submitted');
  assert.equal(await rows(), before + 1);
  assert.deepEqual(errors, []);
});

test('a failed load says why and Try again recovers', { skip }, async (t) => {
  const { page, errors, base } = await setup(t);
  for (const path of PAGES) {
    await page.route('**/api/v1/{dashboard,queue,applications,autopilot,agents}*', (route) => route.fulfill({ status: 500, json: { error: { message: 'The database is busy.' } } }));
    await page.goto(base + path);
    await page.waitForSelector('#failed:not([hidden])');
    assert.match(await page.innerText('#failed'), /The database is busy\./, path);
    assert.equal(await page.isVisible('#loading'), false);
    await page.unrouteAll();
    await page.click('#failed button');
    await page.waitForSelector('#content-body:not([hidden])');
    assert.equal(await page.isVisible('#failed'), false);
  }
  assert.deepEqual(errors, []);
});

test('a new account is told what to do first on every list', { skip }, async (t) => {
  const { page, errors, open } = await setup(t, 375, false);
  for (const path of ['/queue?status=READY', '/applications', '/form-fills']) {
    await open(path);
    assert.equal(await page.isVisible('#list-first a'), true, path);
    assert.equal(await page.isVisible('#list-search'), false, 'nothing to search yet');
  }
  assert.deepEqual(errors, []);
});

test('phone: no sideways scrolling, and the menu opens and closes from the keyboard', { skip }, async (t) => {
  const { page, errors, open } = await setup(t, 375);
  for (const path of PAGES) {
    await open(path);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, path);
  }
  assert.equal(await page.isVisible('#menu'), false);
  await page.focus('.tabbar button');
  await page.keyboard.press('Enter');
  assert.equal(await page.isVisible('#menu a[href="/automation"]'), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.isVisible('#menu'), false);
  assert.equal(await page.evaluate(() => document.activeElement?.matches('.tabbar button')), true);
  assert.deepEqual(errors, []);
});

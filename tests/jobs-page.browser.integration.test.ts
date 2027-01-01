/** In Chrome: the jobs page shows the chosen job beside the list, or in its place on a phone, and its actions are saved. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { signUp, startApi } from './support/start-api.ts';
import { testDb } from './support/test-db.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const skip = !chrome && 'no Chrome on this machine';

async function setup(t: test.TestContext, width: number) {
  const { chromium } = await import('playwright');
  const api = await startApi();
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'ada@example.com');
  const now = new Date().toISOString();
  const db = await testDb(api);
  await db.run(`INSERT INTO job_sources (id, name, feed_url, permission_basis, attribution, allowed_hosts_json, created_at, updated_at)
    VALUES ('s', 'Acme', 'https://example.com', 'test', 'Acme careers', '[]', ?, ?)`, now, now);
  const job = { run: (...values: unknown[]) => db.run(`INSERT INTO jobs (id, source_id, external_id, title, company, description, work_mode, location, apply_url, source_url, posted_at, first_seen_at, last_seen_at, content_hash, pay_min, pay_max, pay_currency, pay_period, pay_source)
    VALUES (?, 's', ?, ?, ?, ?, ?, 'Lagos', ?, ?, ?, ?, ?, ?, 60000, 90000, 'USD', 'YEAR', 'STRUCTURED')`, ...values) };
  for (let i = 0; i < 25; i++) {
    const posted = new Date(Date.now() - i * 86_400_000).toISOString();
    await job.run(`job-${i}`, `${i}`, `Frontend Developer ${i}`, `Company ${i}`, `Build page ${i} with TypeScript and React. <b>Not bold</b>\n\n${'Long text. '.repeat(200)}`, i % 2 ? 'REMOTE' : 'ONSITE', `https://example.com/${i}/apply`, `https://example.com/${i}`, posted, now, now, `${i}`);
  }
  // A one-pixel logo for the whole board, and its size.
  await db.run(`INSERT INTO company_details (source_id, company, employees, employees_year, logo_id, logo_type, logo_image) VALUES ('s', '', 1200, 2026, ?, 'image/png', ?)`, 'a'.repeat(64), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  await db.close();
  const call = (method: string, path: string, body?: unknown) => fetch(api.base + path, { method, headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  assert.equal((await call('PUT', '/api/v1/resume', { resume: { basics: { name: 'Ada', label: 'Frontend Developer' }, skills: [{ name: 'Web', keywords: ['TypeScript', 'React'] }] }, expectedVersion: 0 })).status, 200);
  assert.equal((await call('POST', '/api/v1/saved-searches', { name: 'Frontend', query: 'Frontend Developer', minScore: 1 })).status, 201);
  assert.equal((await call('POST', '/api/v1/recommendations/refresh', {})).status, 200);
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width, height: 812 } });
  const [name, value] = cookie.split('=') as [string, string];
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const open = async (path: string) => { await page.goto(api.base + path); await page.waitForSelector('#content-body:not([hidden])'); };
  const fits = async (where: string) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, where);
  return { page, errors, open, fits, get: async (path: string) => (await (await call('GET', path)).json()).data };
}

test('wide screen: the chosen job is shown beside the list; search, more, save and dismiss work', { skip }, async (t) => {
  const { page, errors, open, fits, get } = await setup(t, 1280);
  await open('/jobs');
  assert.equal(await page.innerText('#detail-title'), 'Frontend Developer 0', 'the first job is open');
  assert.match(await page.innerText('#jobs-status'), /^Showing 20 of 25 jobs/);
  await page.click('#more');
  await page.locator('#jobs-status', { hasText: 'Showing 25 of 25' }).waitFor();
  assert.equal(await page.locator('#results li').count(), 25);
  await page.click('li[data-job-id="job-3"] button');
  assert.equal(await page.innerText('#detail-title'), 'Frontend Developer 3');
  assert.equal(await page.isVisible('#results'), true);
  assert.equal(await page.locator('.job-card[aria-current]').count(), 1);
  assert.match(await page.innerText('#detail'), /USD 60K–90K \/ year/i);
  assert.match(await page.innerText('#detail'), /About 1,200 employees \(Wikidata, 2026\)/);
  assert.equal(await page.locator('#detail img').evaluate(async (image: HTMLImageElement) => { await image.decode(); return image.naturalWidth; }), 1, 'the logo is served and drawn');
  assert.match(await page.innerText('#detail pre'), /<b>Not bold<\/b>/, 'a description is shown as text');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Saved', exact: true }).waitFor();
  assert.deepEqual((await get('/api/v1/jobs/saved')).map((job: { id: string }) => job.id), ['job-3']);
  await page.selectOption('#mode', 'REMOTE');
  await page.click('#search button');
  await page.locator('#jobs-status', { hasText: 'Showing 12 of 12' }).waitFor();
  assert.equal(new URL(page.url()).search, '?workMode=REMOTE');

  // Matched jobs come without description and pay: both are fetched when a job is opened.
  await open('/jobs?view=recommended');
  await page.selectOption('#min', '1');
  await page.locator('#jobs-status', { hasText: '25 matched jobs' }).waitFor();
  await page.locator('#detail pre').waitFor();
  assert.match(await page.innerText('#detail'), /USD 60K/i);
  assert.match(await page.innerText('#detail'), /About 1,200 employees/);
  const gone = await page.innerText('#detail-title');
  await page.getByRole('button', { name: 'Not for me' }).click();
  await page.locator('#jobs-status', { hasText: '24 left' }).waitFor();
  assert.notEqual(await page.innerText('#detail-title'), gone, 'the next job opens');
  await page.getByRole('button', { name: 'Prepare application' }).click();
  assert.match(await page.innerText('#prepare-note'), /I agree that JobPilot may retrieve/);
  await fits('matched');
  assert.deepEqual(errors, []);
});

test('a logo that does not load becomes the first letter of the company', { skip }, async (t) => {
  const { page, open } = await setup(t, 1280);
  await page.route('**/api/v1/company-logos/*', (route) => route.fulfill({ status: 404, body: '' }));
  await open('/jobs');
  await page.locator('#detail span.round-icon', { hasText: 'C' }).waitFor();
  await page.locator('.job-card').first().locator('span.round-icon', { hasText: 'C' }).waitFor();
});

test('answers that arrive late do not touch the job or the list opened since', { skip }, async (t) => {
  const { page, errors, open } = await setup(t, 1280);
  await open('/jobs?view=recommended');
  await page.selectOption('#min', '1');
  await page.locator('#jobs-status', { hasText: '25 matched jobs' }).waitFor();
  const hold = async (pattern: string) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(pattern, async (route) => { await held; await route.continue(); });
    return async () => { const answered = page.waitForResponse(pattern); release(); await answered; await page.waitForTimeout(100); };
  };
  const heading = () => page.innerText('#detail-title');
  let release = await hold('**/api/v1/jobs/job-5');
  await page.click('li[data-job-id="job-5"] button');
  await page.click('li[data-job-id="job-6"] button');
  await page.locator('#detail pre', { hasText: 'Build page 6' }).waitFor();
  await release();
  assert.match(await page.innerText('#detail .chips'), /On-site/, 'job 6 keeps its own facts');

  release = await hold('**/api/v1/queue/job-6/dismiss');
  await page.getByRole('button', { name: 'Not for me' }).click();
  await page.click('li[data-job-id="job-9"] button');
  await release();
  assert.equal(await page.locator('li[data-job-id="job-6"]').count(), 0);
  assert.equal(await heading(), 'Frontend Developer 9');

  await open('/jobs');
  release = await hold('**/api/v1/jobs?query=slow*');
  await page.fill('#query', 'slow');
  await page.click('#search button');
  await page.fill('#query', 'Developer 7');
  await page.click('#search button');
  await page.locator('#jobs-status', { hasText: 'Showing 1 of 1' }).waitFor();
  await release();
  assert.equal(await heading(), 'Frontend Developer 7');
  assert.equal(await page.locator('#results li').count(), 1);
  assert.deepEqual(errors, []);
});

test('phone: a job opens in place of the list, and Back returns to the same place', { skip }, async (t) => {
  const { page, errors, open, fits } = await setup(t, 375);
  await open('/jobs?view=recommended');
  await page.selectOption('#min', '1');
  await page.locator('#jobs-status', { hasText: '25 matched jobs' }).waitFor();
  assert.equal(await page.isVisible('#detail'), false, 'the list comes first');
  const card = page.locator('.job-card').nth(9);
  await card.scrollIntoViewIfNeeded();
  const before = await page.evaluate(() => scrollY);
  await card.click();
  assert.equal(await page.isVisible('#results'), false);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'detail-title');
  await fits('a job');
  await page.goBack();
  await page.locator('#results').waitFor();
  assert.equal(await page.isVisible('#detail'), false);
  assert.ok(Math.abs(await page.evaluate(() => scrollY) - before) < 5, 'same place in the list');
  await card.click();
  await page.getByRole('button', { name: 'Back to jobs' }).click();
  await page.locator('#results').waitFor();
  await fits('the list');
  assert.deepEqual(errors, []);
});

test('saved searches: pausing, automation with consent, and deleting in two steps', { skip }, async (t) => {
  const { page, errors, open, fits, get } = await setup(t, 375);
  await open('/jobs?view=searches');
  await page.getByRole('button', { name: 'Pause Frontend' }).click();
  await page.getByRole('button', { name: 'Resume Frontend' }).click();
  await page.getByRole('button', { name: 'Pause Frontend' }).waitFor();
  await page.click('#searches summary');
  await page.getByLabel('Prepare matches automatically').check();
  assert.match(await page.innerText('#searches'), /I agree that JobPilot may automatically retrieve/);
  await page.getByRole('button', { name: 'Save automation' }).click();
  await page.locator('#searches-status', { hasText: 'Automation saved' }).waitFor();
  assert.equal((await get('/api/v1/saved-searches'))[0].autoPrepare, true);
  await fits('saved searches');
  await page.getByRole('button', { name: 'Delete Frontend' }).click();
  await page.getByRole('button', { name: 'Confirm delete Frontend' }).click();
  await page.locator('#searches', { hasText: 'No saved searches yet' }).waitFor();
  assert.deepEqual(errors, []);
});

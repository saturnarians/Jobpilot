/** In Chrome: a new account is taken through setup (/welcome) once, what it enters is really saved, and it can be skipped. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { toPdf } from '../packages/documents/src/document-export.ts';
import { signUp, startApi } from './support/start-api.ts';
import { testDb } from './support/test-db.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const skip = !chrome && 'no Chrome on this machine';
const CV = `Ada Okafor
Frontend Developer
ada.okafor@example.com | +234 801 234 5678 | Lagos, Nigeria

EXPERIENCE
Frontend Developer (React.js) | Paystack   Jan 2022 - Present
- Built settlement screens in TypeScript and React
Web Developer, Flutterwave   2020 - 2021
- Wrote payout pages

SKILLS
TypeScript, React, CSS, HTML`;

async function setup(t: test.TestContext) {
  const { chromium } = await import('playwright');
  const api = await startApi();
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'ada@example.com');
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const [name, value] = cookie.split('=') as [string, string];
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const get = async (path: string) => (await (await fetch(api.base + path, { headers: { cookie } })).json()).data;
  return { ...api, page, errors, get, cookie };
}

test('a new account uploads a resume, saves searches, chooses how to apply and applies to its first matches', { skip }, async (t) => {
  const ctx = await setup(t);
  const { base, page, errors, get } = ctx;
  const now = new Date().toISOString();
  const db = await testDb(ctx);
  await db.run(`INSERT INTO job_sources (id, name, feed_url, permission_basis, attribution, allowed_hosts_json, created_at, updated_at)
    VALUES ('s', 'Acme', 'https://example.com', 'test', 'Acme careers', '[]', ?, ?)`, now, now);
  const job = { run: (...values: unknown[]) => db.run(`INSERT INTO jobs (id, source_id, external_id, title, company, description, work_mode, location, apply_url, source_url, first_seen_at, last_seen_at, content_hash)
    VALUES (?, 's', ?, ?, 'Acme', 'Build web pages with TypeScript, React, CSS and HTML.', 'REMOTE', 'Lagos', ?, ?, ?, ?, ?)`, ...values) };
  for (const [id, title] of [['good', 'Frontend Developer'], ['senior', 'Senior Frontend Developer']] as const) await job.run(id, id, title, `https://example.com/${id}/apply`, `https://example.com/${id}`, now, now, id);
  await db.close();

  await page.goto(`${base}/dashboard`).catch(() => {}); // The redirect can interrupt the first load.
  await page.waitForURL('**/welcome');
  await page.waitForSelector('#cv-choose:visible');
  await page.setInputFiles('#cv-file', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
  assert.match(await page.innerText('#cv-error'), /PDF, DOC or DOCX/);
  await page.setInputFiles('#cv-file', { name: 'Ada.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await toPdf(CV)) });
  await page.waitForSelector('#cv-read:visible');
  assert.equal(await page.innerText('#cv-name'), 'Ada Okafor');
  assert.equal((await get('/api/v1/dashboard')).resume.exists, false, 'nothing is saved before the person has seen it');
  await page.click('#cv-next');

  await page.waitForSelector('#step-2:visible');
  assert.deepEqual(await page.locator('#titles .chip').allInnerTexts(), ['Frontend Developer', 'Web Developer']);
  for (const tick of await page.locator('#titles .chip input').all()) await tick.uncheck();
  await page.click('#search-next');
  assert.match(await page.innerText('#search-note'), /at least one job title/);
  await page.locator('#titles .chip input').first().check();
  await page.fill('#avoid input[type=text]', 'Senior'); // typed, but Add not pressed
  await page.click('#search-next');
  assert.match(await page.innerText('#search-note'), /remote, local or both/, 'the question has no answer chosen for you');
  await page.waitForFunction(() => document.getElementById('local-name')!.textContent === 'Local (Nigeria)');
  await page.check('input[name="work-where"][value="REMOTE"]');
  await page.click('#tab-filters');
  await page.selectOption('#score', '5');
  await page.click('#search-next');

  await page.waitForSelector('#step-3:visible');
  await page.waitForFunction(() => document.getElementById('auto-prepare-consent')!.textContent!.startsWith('I agree'));
  assert.equal(await page.isChecked('input[value="APPROVAL_REQUIRED"]'), true, 'nothing is submitted without the person by default');
  await page.click('#apply-next');

  await page.waitForSelector('#found:visible', { timeout: 30_000 });
  assert.equal((await get('/api/v1/autopilot')).executionMode, 'APPROVAL_REQUIRED');
  assert.equal((await get('/api/v1/saved-searches'))[0].autoPrepare, true);
  assert.equal((await get('/api/v1/daily-digest')).enabled, true);
  assert.deepEqual((await get('/api/v1/candidate-profiles')).map((profile: { name: string }) => profile.name), ['My resume']);
  assert.deepEqual(await page.locator('#matches li strong').allInnerTexts(), ['Frontend Developer']);
  assert.equal(await page.isVisible('#see-all'), true);

  // Going back changes the same search instead of adding a copy.
  await page.click('#change');
  await page.fill('#where', 'Lagos');
  await page.click('#search-next');
  await page.waitForSelector('#step-3:visible');
  await page.click('#apply-next');
  await page.waitForSelector('#found:visible', { timeout: 30_000 });
  const searches = await get('/api/v1/saved-searches');
  assert.deepEqual(searches.map((search: Record<string, unknown>) => [search.query, search.location, search.workMode, search.minScore, search.exclude]), [['Frontend Developer', 'Lagos', 'REMOTE', 5, ['Senior']]]);
  assert.equal((await get('/api/v1/resume')).resume.basics.name, 'Ada Okafor');

  // Apply: the first click shows the agreement, the second opens the job to prepare it.
  const apply = page.getByRole('button', { name: 'Apply: Frontend Developer at Acme' });
  await apply.click();
  assert.match(await page.innerText('#apply-consent'), /I agree that JobPilot may retrieve/);
  await apply.click();
  await page.waitForURL('**/instant-apply/sessions/*');

  // Done once: setup now leads to the overview, which names the one step left.
  await page.goto(`${base}/welcome`).catch(() => {});
  await page.waitForURL('**/dashboard');
  await page.waitForSelector('#content-body:not([hidden])');
  assert.equal(await page.innerText('#hero-title'), 'Welcome back, Ada');
  assert.equal(await page.innerText('#setup-title'), 'One step left');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.fill('#job-link', 'https://example.com/careers/1');
  await page.click('.paste button');
  await page.waitForURL('**/launch?url=*');
  assert.equal(await page.inputValue('#job-url'), 'https://example.com/careers/1');
  assert.deepEqual(errors, []);
});

test('setup can be skipped, and Ctrl K goes to any page', { skip }, async (t) => {
  const { base, page, errors } = await setup(t);
  await page.goto(`${base}/welcome`);
  await page.click('#skip');
  await page.waitForURL('**/dashboard');
  await page.waitForSelector('#content-body:not([hidden])');
  assert.equal(await page.innerText('#setup-title'), '3 steps left to finish setting up');
  await page.click('#setup-hide');
  await page.reload();
  await page.waitForSelector('#content-body:not([hidden])');
  assert.equal(await page.isVisible('#setup-bar'), false, 'hidden stays hidden');
  await page.keyboard.press('Control+k');
  await page.keyboard.type('autom');
  await page.keyboard.press('Enter');
  await page.waitForURL('**/automation');
  assert.deepEqual(errors, []);
});

test('skipping setup with a resume but no search still gives JobPilot the resume\'s job titles to look for', { skip }, async (t) => {
  const { base, page, errors, get, cookie } = await setup(t);
  const put = await fetch(`${base}/api/v1/resume`, { method: 'PUT', headers: { cookie, origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ expectedVersion: 0, resume: { basics: { name: 'Ada', label: 'Frontend Developer (React.js) | Remote' }, work: [{ name: 'Paystack', position: 'Web Developer' }] } }) });
  assert.equal(put.status, 200, await put.text());
  await page.goto(`${base}/welcome`);
  await page.waitForSelector('#step-2:not([hidden])');
  await page.click('#skip');
  await page.waitForURL('**/dashboard');
  const searches = await get('/api/v1/saved-searches') as Array<{ query: string; autoPrepare: boolean; autoSubmit: boolean }>;
  assert.deepEqual(searches.map((search) => search.query).sort(), ['Frontend Developer', 'Web Developer']);
  assert.ok(searches.every((search) => !search.autoPrepare && !search.autoSubmit), 'no automation without the user agreeing to it');
  assert.deepEqual(errors, []);
});

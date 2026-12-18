/** In Chrome: the answers and the fit score on the Automation page save themselves, and only what was changed. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { signUp, startApi } from './support/start-api.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const skip = !chrome && 'no Chrome on this machine';
const key = randomBytes(32).toString('base64');

async function setup(t: test.TestContext, env: Record<string, string>) {
  const { chromium } = await import('playwright');
  const api = await startApi(env);
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'ada@example.com');
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(api.base + path, { method, headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, `${method} ${path}: ${response.status}`);
    return (await response.json()).data;
  };
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const [name, value] = cookie.split('=') as [string, string];
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const open = async () => { await page.goto(`${api.base}/automation`); await page.waitForSelector('#content-body:not([hidden])'); };
  const state = (fold: string) => page.innerText(`#${fold} .state`);
  const type = async (id: string, text: string) => { await page.fill(`#${id}`, text); await page.press(`#${id}`, 'Tab'); };
  const says = (fold: string, text: string) => page.locator(`#${fold} [role=status]`, { hasText: text }).waitFor();
  return { page, errors, open, state, type, says, call };
}

test('answers save on their own and keep the rest of the resume', { skip }, async (t) => {
  const { page, errors, open, state, type, says, call } = await setup(t, { JOBPILOT_DATA_ENCRYPTION_KEY: key });
  const work = [{ name: 'Acme', position: 'Engineer' }];
  const profiles = [{ network: 'Mastodon', url: 'https://example.social/@ada' }, { network: 'LinkedIn', url: 'https://linkedin.com/in/old' }];
  await call('PUT', '/api/v1/resume', { resume: { basics: { name: 'Ada', email: 'ada@example.com', profiles }, work }, expectedVersion: 0 });
  await call('PUT', '/api/v1/application-answers', { category: 'RELOCATION', answer: 'Yes, within Europe' });
  await open();
  assert.deepEqual([await state('personal'), await state('address'), await state('work'), await state('links')], ['1 to fill in', '2 to fill in', '2 to fill in', 'Complete']);

  await page.click('#personal summary');
  await type('p-phone', '+234 800 000 0000');
  await says('personal', 'Saved.');
  assert.equal(await state('personal'), 'Complete');
  await page.click('#address summary');
  await type('p-countryCode', '12');
  await says('address', 'Two letters');
  // One right after the other: both must be kept.
  await page.fill('#p-countryCode', 'ng');
  await page.fill('#p-city', 'Lagos');
  await page.press('#p-city', 'Tab');
  await says('address', 'Saved.');
  await page.click('#links summary');
  await type('p-linkedin', 'https://linkedin.com/in/ada');
  await says('links', 'Saved.');

  await page.click('#work summary');
  assert.equal(await page.inputValue('#a-RELOCATION'), 'Yes, within Europe', 'an answer in other words is shown as it is');
  await page.selectOption('#a-WORK_AUTHORIZATION', 'Yes');
  await page.selectOption('#a-VISA_SPONSORSHIP', 'No');
  await page.selectOption('#a-RELOCATION', '');
  await says('work', 'Saved.');
  await page.waitForFunction(() => document.querySelector('#work .state')!.textContent === 'Complete');
  await page.waitForLoadState('networkidle');

  const { resume } = await call('GET', '/api/v1/resume');
  assert.deepEqual(resume.basics, { name: 'Ada', email: 'ada@example.com', phone: '+234 800 000 0000', location: { city: 'Lagos', countryCode: 'NG' },
    profiles: [profiles[0], { network: 'LinkedIn', url: 'https://linkedin.com/in/ada' }] });
  assert.deepEqual(resume.work, work);
  const answers = await call('GET', '/api/v1/application-answers');
  assert.deepEqual(answers.map((item: { category: string; answer: string }) => [item.category, item.answer]).sort(), [['VISA_SPONSORSHIP', 'No'], ['WORK_AUTHORIZATION', 'Yes']]);
  await open();
  assert.equal(await page.inputValue('#p-city'), 'Lagos');

  await page.route('**/api/v1/resume', (route) => route.fulfill({ status: 500, json: { error: { message: 'The database is busy.' } } }));
  await page.click('#personal summary');
  await type('p-name', 'Ada L');
  await says('personal', 'Not saved. The database is busy.');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(errors, []);
});

test('the slider sets the minimum score of every saved search', { skip }, async (t) => {
  const { page, errors, open, call } = await setup(t, { JOBPILOT_DATA_ENCRYPTION_KEY: '' });
  await open();
  assert.equal(await page.isDisabled('#min-score'), true, 'nothing to set yet');
  assert.match(await page.innerText('#score-note'), /Save a search first/);
  assert.equal(await page.isDisabled('#a-SALARY'), true, 'without a key these answers cannot be kept');
  for (const [name, minScore] of [['A', 6], ['B', 8]] as const) await call('POST', '/api/v1/saved-searches', { name, query: `engineer ${name}`, minScore });
  await open();
  assert.equal(await page.innerText('#score-value'), '6/10');
  assert.match(await page.innerText('#score-note'), /from 6 to 8/);
  await page.focus('#min-score');
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
  assert.equal(await page.innerText('#score-value'), '9/10');
  await page.locator('#score-result', { hasText: 'Saved for all 2' }).waitFor();
  assert.deepEqual((await call('GET', '/api/v1/saved-searches')).map((search: { minScore: number }) => search.minScore), [9, 9]);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'min-score', 'the keyboard stays on the slider');
  assert.deepEqual(errors, []);
});

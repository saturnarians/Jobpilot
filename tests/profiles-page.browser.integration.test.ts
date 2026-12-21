/** In Chrome: the Profiles page lists your profiles, creates one, saves its facts and CV choice, and archives it. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { signUp, startApi } from './support/start-api.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));

test('Profiles page: create, choose facts, save, archive', { skip: !chrome && 'no Chrome on this machine', timeout: 60_000 }, async (t) => {
  const api = await startApi();
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'profiles@example.com');
  const fact = await fetch(`${api.base}/api/v1/profile/facts`, { method: 'POST', headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: JSON.stringify({ key: 'skills', value: 'TypeScript' }) });
  assert.equal(fact.status, 201);

  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const [name, value] = cookie.split('=') as [string, string];
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  page.on('dialog', (dialog) => void dialog.accept());

  await page.goto(`${api.base}/resume/profiles`);
  await page.getByText('No profiles yet.').waitFor();
  await page.fill('#profile-name', 'Backend Engineer');
  await page.click('#profile-create');
  await page.getByText('Created Backend Engineer.').waitFor();
  await page.click('#profiles summary');
  await page.getByLabel('skills: TypeScript').check();
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByText('Saved Backend Engineer · version 2.').waitFor();
  assert.match(await page.innerText('#profiles summary'), /version 2 · 1 facts · 0 CVs/);

  await page.click('#profiles summary');
  await page.getByRole('button', { name: 'Archive Backend Engineer' }).click();
  await page.getByText('Archived Backend Engineer.').waitFor();
  await page.getByText('No profiles yet.').waitFor();
  // The archived name is free again.
  await page.fill('#profile-name', 'Backend Engineer');
  await page.click('#profile-create');
  await page.getByText('Created Backend Engineer.').waitFor();
});

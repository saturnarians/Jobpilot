/** In Chrome: the CV check page shows the score and fixes, an Edit link opens the right job, a job's CV match works, and axe finds nothing serious. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { signUp, startApi } from './support/start-api.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));

test('CV check page: score, fixes with Edit links into the editor, the overview card, the job match, accessible', { skip: !chrome && 'no Chrome on this machine', timeout: 90_000 }, async (t) => {
  const api = await startApi();
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'cv-check-page@example.com');
  const resume = { basics: { name: 'Ada Okafor', label: 'Backend Engineer', email: 'ada@example.com', phone: '+234 801', location: { city: 'Lagos', countryCode: 'NG' } },
    work: [{ name: 'Paystack', position: 'Engineer', startDate: '2022-01', highlights: ['Built APIs for 3 teams'] },
      { name: 'Flutterwave', position: 'Intern', startDate: '2021-01', endDate: '2021-12', highlights: ['Responsible for payout workers'] }],
    skills: [{ name: 'Backend', keywords: ['TypeScript', 'Node.js'] }] };
  assert.equal((await fetch(`${api.base}/api/v1/resume`, { method: 'PUT', headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: JSON.stringify({ resume, expectedVersion: 0 }) })).status, 200);
  const store = new SqliteStore(api.dbPath);
  t.after(() => store.close());
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('s','S','https://example.com/feed','Public API','https://example.com/terms',$1,'S','["example.com"]',1,$1,$1)`, [now]);
  await store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,dedupe_key)
    VALUES ('job-1','s','1','Backend Engineer','Acme','Remote - Nigeria','REMOTE','Requirements:\n- TypeScript\n- Docker','https://example.com/1','https://example.com/1',$1,$1,$1,'h','acme|backend')`, [now]);

  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const [name, value] = cookie.split('=') as [string, string];
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();

  await page.goto(`${api.base}/resume/check`);
  await page.locator('#check-score:not([hidden])').waitFor();
  // Word and PDF downloads of the CV, with every accepted fix.
  for (const [id, file] of [['#check-download-docx', /-CV\.docx$/], ['#check-download-pdf', /-CV\.pdf$/]] as const) {
    const [download] = await Promise.all([page.waitForEvent('download'), page.click(id)]);
    assert.match(download.suggestedFilename(), file);
  }
  assert.match(await page.locator('#check-total').innerText(), /^\d+$/);
  assert.equal(await page.locator('#check-groups meter').count(), 5);
  const { default: AxeBuilder } = await import('@axe-core/playwright');
  const serious = (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze()).violations.filter((item) => item.impact === 'serious' || item.impact === 'critical');
  assert.deepEqual(serious.map((item) => item.id), [], 'no serious accessibility problems');

  // AutoFix on the page: propose, add a detail, accept; the score is redrawn and the resume saved.
  const before = Number(await page.locator('#check-total').innerText());
  const line = page.locator('#check-list li li', { hasText: 'Responsible for' }).first();
  await line.getByRole('button', { name: /Fix it/ }).click();
  const proposed = line.locator('.autofix textarea');
  await proposed.waitFor();
  assert.equal(await proposed.inputValue(), 'Responsible for payout workers');
  await proposed.fill('Ran payout workers for 4 countries');
  await line.getByRole('button', { name: 'Accept' }).click();
  await page.getByText('Saved to your resume.').waitFor();
  assert.ok(Number(await page.locator('#check-total').innerText()) > before, 'the score went up');
  const saved = await (await fetch(`${api.base}/api/v1/resume`, { headers: { cookie } })).json() as { data: { resume: { work: Array<{ highlights: string[] }> } } };
  assert.equal(saved.data.resume.work[1]!.highlights[0], 'Ran payout workers for 4 countries');

  // The weak point is fixed now; another one still has an Edit link into the editor.
  await page.goto(`${api.base}/resume/check`);
  await page.locator('#check-score:not([hidden])').waitFor();
  const edit = page.locator('#check-list li li', { hasText: 'Show teamwork' }).getByRole('link', { name: /Edit/ }).first();
  const href = await edit.getAttribute('href');
  assert.equal(href, '/resume/experience#work-0');
  await edit.click();
  await page.waitForURL(/\/resume\/experience#work-0$/);
  await page.locator('#work-0[open]').waitFor();
  assert.equal(await page.locator('#work-1').evaluate((box) => (box as HTMLDetailsElement).open), false, 'only the linked job is opened');

  // The overview shows the same score and the biggest gains, each opening the field to change.
  await page.goto(`${api.base}/resume/check`);
  await page.locator('#check-score:not([hidden])').waitFor();
  const score = await page.locator('#check-total').innerText();
  await page.goto(`${api.base}/dashboard`);
  await page.locator('#cv-card:not([hidden])').waitFor();
  assert.equal(await page.locator('#cv-card-total').innerText(), score, 'the same score as the CV check page');
  const gains = page.locator('#cv-card-fixes li');
  assert.ok(await gains.count() >= 1 && await gains.count() <= 3, 'up to three gains');
  assert.match(await gains.first().locator('a').getAttribute('href') ?? '', /^\/resume/);
  for (const gain of await gains.allInnerTexts()) assert.match(gain, /Up to \d+(\.\d)? points\./, 'at most one decimal');
  // A failing check hides the card; the rest of the overview still works.
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/v1/cv-check', (route) => route.fulfill({ status: 500, json: { error: { message: 'Busy.' } } }));
  const failed = page.waitForResponse('**/api/v1/cv-check');
  await page.reload();
  await page.locator('#content-body:not([hidden])').waitFor();
  await failed;
  assert.equal(await page.isVisible('#cv-card'), false);
  assert.equal(await page.isVisible('#hero'), true);
  assert.deepEqual(errors, []);
  await page.unrouteAll();

  // A job's CV match on the Jobs page.
  await page.goto(`${api.base}/jobs`);
  await page.locator('.job-card', { hasText: 'Backend Engineer' }).first().click();
  await page.getByRole('button', { name: 'Check my CV for this job' }).click();
  await page.getByRole('heading', { name: /CV match: \d+\/100/ }).waitFor();
  assert.match(await page.locator('.cv-match').innerText(), /Required, not on your CV: docker/);
});

/**
 * Under a sign-in surge the API answers "busy, try again" instead of freezing, and the sign-in page tries again by
 * itself (docs/features/accounts.md#password-checks-under-load).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { signUp, startApi } from './support/start-api.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));

test('a flood of logins gets 503 + Retry-After beyond the waiting limit, /health stays quick, and the page retries', { skip: !chrome && 'no Chrome on this machine', timeout: 180_000 }, async (t) => {
  const api = await startApi({ JOBPILOT_PASSWORD_CHECKS_AT_ONCE: '1', JOBPILOT_PASSWORD_CHECKS_WAITING: '5', JOBPILOT_TRUST_PROXY: '1' });
  t.after(() => api.stop());
  await signUp(api.base, 'surge-ada@example.com');
  const login = (n: number) => fetch(`${api.base}/api/v1/auth/login`, { method: 'POST',
    headers: { 'content-type': 'application/json', origin: api.base, 'x-forwarded-for': `100.64.0.${n}` },
    body: JSON.stringify({ email: `surge-${n}@example.com`, password: 'not the right password at all' }) });

  const healthTimes: number[] = [];
  const flood = Promise.all(Array.from({ length: 40 }, (_, n) => login(n)));
  for (let i = 0; i < 5; i++) { const before = performance.now(); await fetch(`${api.base}/health`); healthTimes.push(performance.now() - before); }
  const answers = await flood;
  const busy = answers.filter((response) => response.status === 503);
  assert.ok(busy.length >= 20, `most of 40 logins at once were told to retry (got ${busy.length})`);
  assert.equal(busy[0]!.headers.get('retry-after'), '3');
  assert.equal((await busy[0]!.json() as { error: { code: string } }).error.code, 'BUSY');
  assert.ok(answers.every((response) => response.status === 503 || response.status === 401), 'the rest were checked normally');
  assert.ok(Math.max(...healthTimes) < 1000, `/health answered during the flood (slowest ${Math.round(Math.max(...healthTimes))} ms)`);

  // The page: the first answer is "busy", the second goes through.
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  let calls = 0;
  await page.route('**/api/v1/auth/login', async (route) => {
    if (calls++ === 0) return route.fulfill({ status: 503, headers: { 'retry-after': '1' }, json: { error: { code: 'BUSY', message: 'busy' } } });
    return route.continue();
  });
  await page.goto(`${api.base}/login`);
  await page.fill('#email', 'surge-ada@example.com');
  await page.fill('#password', 'correct horse battery staple');
  await page.click('#submit');
  await page.locator('#status', { hasText: 'Lots of people are signing in' }).waitFor();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 20_000 });
  assert.equal(calls, 2, 'one busy answer, then signed in');
});

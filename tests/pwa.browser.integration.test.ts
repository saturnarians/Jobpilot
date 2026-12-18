/** In Chrome: JobPilot can be installed, shows its own page when offline, and keeps no personal data in the browser's cache. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { signUp, startApi } from './support/start-api.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));

test('installable; offline page without a network; only that page and the styles are stored', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  const { chromium } = await import('playwright');
  const api = await startApi();
  t.after(() => api.stop());
  const [name, value] = (await signUp(api.base, 'pwa@example.com')).split('=') as [string, string];
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  const blocked: string[] = [];
  page.on('console', (message) => { if (/Content Security Policy/.test(message.text())) blocked.push(message.text()); });

  await page.goto(`${api.base}/dashboard`);
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  const devtools = await context.newCDPSession(page);
  const { installabilityErrors } = await devtools.send('Page.getInstallabilityErrors');
  // Test contexts are incognito windows, where Chrome never installs apps; anything else is a real problem.
  assert.deepEqual(installabilityErrors.map((error) => error.errorId).filter((id) => id !== 'in-incognito'), []);

  await page.goto(`${api.base}/resume`);
  await page.locator('#resume-form:not([hidden])').waitFor();
  const stored = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const cache of await caches.keys()) for (const request of await (await caches.open(cache)).keys()) urls.push(new URL(request.url).pathname);
    return urls.sort();
  });
  assert.deepEqual(stored, ['/assets/jobpilot.css', '/offline']);

  await context.setOffline(true);
  await page.goto(`${api.base}/resume`);
  assert.equal(await page.innerText('h1'), 'You are offline');
  assert.notEqual(await page.evaluate(() => getComputedStyle(document.querySelector('button')!).backgroundColor), 'rgb(239, 239, 239)', 'the offline page is styled');
  await context.setOffline(false);
  await page.click('#retry');
  await page.locator('#resume-form:not([hidden])').waitFor();
  assert.deepEqual(blocked, []);
});

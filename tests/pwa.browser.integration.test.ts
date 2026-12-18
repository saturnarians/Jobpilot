/** In Chrome: JobPilot can be installed as an app. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { signUp, startApi } from './support/start-api.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));

test('Chrome accepts JobPilot as an installable app', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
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

  await page.goto(`${api.base}/queue`); // Not the overview: it sends a new account on to setup.
  const devtools = await context.newCDPSession(page);
  const { installabilityErrors } = await devtools.send('Page.getInstallabilityErrors');
  // Test contexts are incognito windows, where Chrome never installs apps; anything else is a real problem.
  assert.deepEqual(installabilityErrors.map((error) => error.errorId).filter((id) => id !== 'in-incognito'), []);

  assert.deepEqual(blocked, []);
});

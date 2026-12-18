/** In Chrome: choosing how much JobPilot does on the Account page, and seeing it on the Automation page. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { signUp, startApi } from './support/start-api.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));

async function openAs(t: test.TestContext, env: Record<string, string>) {
  const { chromium } = await import('playwright');
  const api = await startApi(env);
  t.after(() => api.stop());
  const [name, value] = (await signUp(api.base, 'ada@example.com')).split('=') as [string, string];
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  const open = async (path: string, ready: string) => { await page.goto(api.base + path); await page.waitForSelector(ready); };
  return { page, open };
}

test('the choice is saved, survives a reload and shows on the Automation page', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  const { page, open } = await openAs(t, { JOBPILOT_AUTOPILOT_SUBMIT: 'true', JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS: 'lever-rehearsal' });
  const checked = () => page.locator('#mode input:checked').getAttribute('value');
  await open('/account', '#mode:not([hidden])');
  assert.equal(await checked(), 'APPROVAL_REQUIRED', 'asking first is the default');
  for (const [mode, shown] of [['AUTONOMOUS', /Review is optional/], ['MANUAL', /You submit everything/]] as const) {
    await page.check(`#mode input[value=${mode}]`);
    assert.match(await page.innerText('#mode-result'), /Not saved yet/);
    await page.click('#mode-save');
    await page.waitForFunction(() => document.getElementById('mode-result')!.textContent === 'Saved.');
    await open('/automation', '#content-body:not([hidden])');
    assert.match(await page.innerText('#mode-card'), shown);
    await open('/account', '#mode:not([hidden])');
    assert.equal(await checked(), mode);
  }
});

test('while submitting is off on the server, skipping the review cannot be chosen and both pages say so', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  const { page, open } = await openAs(t, { JOBPILOT_AUTOPILOT_SUBMIT: 'false', JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS: '' });
  await open('/account', '#mode:not([hidden])');
  assert.equal(await page.isDisabled('#mode input[value=AUTONOMOUS]'), true);
  assert.equal(await page.isDisabled('#mode input[value=MANUAL]'), false);
  assert.match(await page.innerText('#mode-note'), /turned off on this server/);
  await open('/automation', '#content-body:not([hidden])');
  assert.match(await page.innerText('#mode-card'), /turned off on this server/);
});

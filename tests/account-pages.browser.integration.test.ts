/** In Chrome: the account pages, and links to the sections that used to be on one page. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signUp, startApi } from './support/start-api.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));

test('plan, tokens, AI key and data pages work; old links still lead to the right page; deleting asks for the phrase', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  const { chromium } = await import('playwright');
  const api = await startApi({ JOBPILOT_OWN_AI_KEYS: 'false' });
  t.after(() => api.stop());
  const [name, value] = (await signUp(api.base, 'ada@example.com')).split('=') as [string, string];
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const open = async (path: string) => {
    await page.goto(api.base + path);
    await page.waitForSelector('#content-body:not([hidden])');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${path} fits a phone`);
  };

  await open('/account?billing=returned');
  assert.match(await page.innerText('#plan'), /Self-hosted/);
  assert.match(await page.innerText('#plan-note'), /as soon as Paystack confirms/);
  await page.click('.subnav a[href="/account/ai"]');
  await page.waitForSelector('#own-ai-off:not([hidden])');
  assert.equal(await page.isVisible('#own-ai'), false);

  for (const [hash, path] of [['telegram', '/account/connections'], ['tokens', '/account/connections'], ['data', '/account/data'], ['own-ai', '/account/ai']]) {
    await page.goto('about:blank');
    await page.goto(`${api.base}/account#${hash}`).catch(() => {}); // The redirect can interrupt the first load.
    await page.waitForURL(api.base + path);
  }

  await open('/account/connections');
  assert.equal(await page.isVisible('#telegram'), false, 'no bot on this server');
  await page.click('#token-form summary');
  await page.click('#token-create');
  await page.locator('#token-note', { hasText: 'Give the token a name' }).waitFor();
  await page.fill('#token-name', 'Laptop');
  await page.click('#token-create');
  await page.waitForSelector('#token-new:not([hidden])');
  assert.match(await page.innerText('#token-value'), /^jp_pat_/);
  await page.click('button[aria-label="Revoke Laptop"]');
  await page.locator('#token-list', { hasText: 'revoked' }).waitFor();

  await open('/account/data');
  assert.match(await page.innerText('#visits'), /No one has opened your account/);
  await page.click('#content-body summary');
  await page.fill('#delete-password', 'correct horse battery staple');
  await page.click('#delete');
  await page.locator('#delete-note', { hasText: 'Type DELETE MY ACCOUNT' }).waitFor();
  assert.equal(await page.evaluate(async () => (await fetch('/api/v1/auth/me')).status), 200, 'still there');
  await page.fill('#delete-confirm', 'DELETE MY ACCOUNT');
  await page.click('#delete');
  await page.waitForURL(`${api.base}/login`);
  assert.deepEqual(errors, []);
});

test('AI key: a refused key is explained, a working one is used and can be removed; Telegram gives a link code', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  const KEY = 'sk-mock-ada-0123456789abcdWXYZ';
  const provider = createServer((request, response) => {
    request.resume().on('end', () => {
      response.setHeader('content-type', 'application/json');
      if (request.headers.authorization !== `Bearer ${KEY}`) { response.statusCode = 401; return response.end('{"error":{"message":"bad key"}}'); }
      response.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => provider.close());
  const { chromium } = await import('playwright');
  const api = await startApi({ JOBPILOT_OWN_AI_KEYS: 'true', JOBPILOT_DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64'), JOBPILOT_LLM_PROVIDER: '',
    JOBPILOT_OWN_AI_EXTRA_PROVIDERS: `mock|Mock AI|http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,
    JOBPILOT_TELEGRAM_BOT_TOKEN: `123456789:${'A'.repeat(35)}`, JOBPILOT_TELEGRAM_BOT_USERNAME: 'jobpilot_test_bot', JOBPILOT_TELEGRAM_MODE: 'webhook', JOBPILOT_TELEGRAM_WEBHOOK_SECRET: 's'.repeat(40) });
  t.after(() => api.stop());
  const [name, value] = (await signUp(api.base, 'ada@example.com')).split('=') as [string, string];
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  await context.addCookies([{ name, value, url: api.base }]);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', (dialog) => void dialog.accept());
  const note = (text: string) => page.locator('#own-ai-note', { hasText: text }).waitFor();

  await page.goto(`${api.base}/account/ai`);
  await page.waitForSelector('#own-ai-state:has-text("Not set")');
  await page.selectOption('#own-ai-provider', 'mock');
  await page.fill('#own-ai-model', 'mock-model');
  await page.check('#own-ai-accept');
  await page.fill('#own-ai-key', 'sk-mock-wrong-0123456789abcd');
  await page.click('#own-ai-save');
  await page.waitForFunction(() => /refused|rejected|not accept/i.test(document.getElementById('own-ai-note')!.textContent!));
  assert.equal(await page.isVisible('#own-ai-remove'), false);
  await page.fill('#own-ai-key', KEY);
  await page.click('#own-ai-save');
  await note('Saved.');
  assert.match(await page.innerText('#own-ai-state'), /Using Mock AI \(mock-model\) with the key ending WXYZ/);
  assert.equal(await page.inputValue('#own-ai-key'), '', 'the key does not stay on the page');
  await page.click('#own-ai-remove');
  await note('Your AI key was removed.');

  await page.goto(`${api.base}/account/connections`);
  await page.click('#telegram-link');
  await page.waitForSelector('#telegram-code:not([hidden])');
  assert.match(await page.innerText('#telegram-command'), /^\/link [A-Z0-9-]+$/);
  assert.match(await page.getAttribute('#telegram-deeplink', 'href') ?? '', /^https:\/\/t\.me\/jobpilot_test_bot/);
  assert.deepEqual(errors, []);
});

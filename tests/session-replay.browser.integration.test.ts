/**
 * Session replay (docs/operations/session-replay.md), end to end in Chrome with PostHog's real script, sending to
 * a fake PostHog server on this machine that keeps everything it receives. Proves: nothing is sent before consent;
 * after consent a recording is sent; no page text and nothing typed is in it; only recording events are sent;
 * "No thanks" stops it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { startApi } from './support/start-api.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const KEY = 'phc_testprojectkey0123456789abcdefghij';
const OPERATOR = 'Quokka Operator Ltd';
const TYPED = 'zebra.secret@example.com';

/** PostHog gzips parts of each snapshot into strings inside the JSON; unpack them so the text checks see everything. */
function unpack(value: unknown): unknown {
  if (typeof value === 'string' && value.charCodeAt(0) === 0x1f && value.charCodeAt(1) === 0x8b) {
    try { return unpack(JSON.parse(gunzipSync(Buffer.from(value, 'latin1')).toString('utf8'))); } catch { return value; }
  }
  if (Array.isArray(value)) return value.map(unpack);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unpack(item)]));
  return value;
}

/** Fake PostHog: answers config/flags with "recording on" and keeps every body it is sent, decompressed. */
async function fakePostHog() {
  const received: Array<{ path: string; body: string }> = [];
  const readBody = async (request: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    let text: string;
    try { text = gunzipSync(raw).toString('utf8'); } catch { text = raw.toString('utf8'); }
    try { return JSON.stringify(unpack(JSON.parse(text))); } catch { return text; }
  };
  const server = createServer(async (request, response) => {
    // Any origin, no credentials: PostHog's requests carry no cookies (it uses localStorage after consent).
    response.setHeader('access-control-allow-origin', '*');
    response.setHeader('access-control-allow-headers', request.headers['access-control-request-headers'] ?? '*');
    response.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (request.method === 'OPTIONS') { response.statusCode = 204; response.end(); return; }
    const url = new URL(request.url ?? '/', 'http://fake');
    const body = request.method === 'POST' ? await readBody(request) : '';
    received.push({ path: url.pathname, body });
    response.setHeader('content-type', 'application/json');
    const recording = { endpoint: '/s/', recorderVersion: 'v2', sampleRate: null, minimumDurationMilliseconds: null, linkedFlag: null };
    if (url.pathname.endsWith('/config')) response.end(JSON.stringify({ token: KEY, sessionRecording: recording, supportedCompression: ['gzip', 'gzip-js'], autocapture_opt_out: true }));
    else if (url.pathname.startsWith('/flags')) response.end(JSON.stringify({ flags: {}, featureFlags: {}, sessionRecording: recording, supportedCompression: ['gzip', 'gzip-js'] }));
    else response.end('{"status":1}');
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { received, host: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

test('replay: off by default; with a key, consent first, then a recording with all text hidden', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  const { chromium } = await import('playwright');
  const posthog = await fakePostHog();
  t.after(() => posthog.close());

  // Off: no banner, no loader, no PostHog host in the CSP.
  const plain = await startApi({});
  t.after(() => plain.stop());
  const off = await fetch(`${plain.base}/login`);
  assert.ok(!(await off.clone().text()).includes('replay-consent'));
  assert.ok(!off.headers.get('content-security-policy')!.includes('posthog'));
  assert.equal((await fetch(`${plain.base}/assets/replay.js`)).status, 404);

  const api = await startApi({ JOBPILOT_POSTHOG_KEY: KEY, JOBPILOT_POSTHOG_HOST: posthog.host, JOBPILOT_OPERATOR_NAME: OPERATOR, JOBPILOT_PRIVACY_EMAIL: 'privacy@quokka.example' });
  t.after(() => api.stop());
  const csp = (await fetch(`${api.base}/login`)).headers.get('content-security-policy')!;
  assert.ok(csp.includes(`connect-src 'self' ${posthog.host};`), csp);
  assert.match(csp, /script-src 'nonce-[A-Za-z0-9+/]{24}';/, 'no outside script source');
  const privacy = await (await fetch(`${api.base}/privacy`)).text();
  assert.ok(privacy.includes('id="screen-recordings"') && privacy.includes('Screen recordings:'), 'the policy describes it and lists PostHog');

  const browser = await chromium.launch({ executablePath: chrome });
  t.after(() => browser.close());
  // A normal desktop user agent: PostHog drops events from headless browsers as bots.
  const page = await browser.newPage({ userAgent: 'Mozilla/5.0 (X11; Fedora; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36' });
  // ...and from browsers that say they are automated.
  await page.addInitScript(() => { Object.defineProperty(navigator, 'webdriver', { get: () => false }); });
  const errors: string[] = [];
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });

  await page.goto(`${api.base}/privacy`);
  assert.ok(await page.isVisible('#replay-consent'), 'the banner asks first');
  await page.waitForTimeout(1000);
  assert.equal(posthog.received.length, 0, 'nothing is sent before consent');

  await page.click('#replay-allow');
  await page.goto(`${api.base}/login`);
  assert.ok(!(await page.isVisible('#replay-consent')), 'the choice is remembered');
  // Recording starts once PostHog's config reply arrives; leaving the page before that records nothing.
  await page.waitForFunction(() => (window as unknown as { posthog?: { sessionRecordingStarted?(): boolean } }).posthog?.sessionRecordingStarted?.());
  await page.fill('input[type=email]', TYPED);
  await page.mouse.wheel(0, 300);
  await page.goto(`${api.base}/privacy`);
  await page.mouse.wheel(0, 600);
  const deadline = Date.now() + 20_000;
  // Wait for both pages' own snapshots (a meta event carries the address): the uploads can arrive in any order.
  const metas = ['privacy', 'login'].map((path) => `"href":"${api.base}/${path}"`);
  while (Date.now() < deadline && !metas.every((meta) => posthog.received.some((item) => item.body.includes(meta)))) await page.waitForTimeout(500);

  const sent = posthog.received.map((item) => item.body).join('\n');
  assert.ok(sent.includes('$snapshot'), `a recording was sent (got: ${posthog.received.map((item) => item.path).join(', ')})`);
  assert.ok(sent.includes('"type":2'), 'a full page snapshot was unpacked and checked');
  assert.ok(metas.every((meta) => sent.includes(meta)), 'both pages were recorded');
  for (const text of [OPERATOR, 'Quokka', 'data controller', 'Sign in', 'JobPilot']) assert.ok(!sent.includes(text), `page text is masked: found "${text}"`);
  assert.ok(!sent.includes(TYPED) && !sent.includes('zebra'), 'typed text is masked');
  const events = [...sent.matchAll(/"event"\s*:\s*"([^"]+)"/g)].map((match) => match[1]);
  assert.ok(events.length && events.every((name) => name === '$snapshot' || name.startsWith('$session_')), `only recording events: ${[...new Set(events)]}`);
  assert.deepEqual(errors.filter((text) => /Content Security Policy|Refused/.test(text)), [], 'nothing blocked by the CSP');

  // No thanks: stops, and nothing more is sent.
  await page.click('#replay-settings');
  await page.click('#replay-deny');
  await page.waitForTimeout(1500);
  const before = posthog.received.length;
  await page.goto(`${api.base}/login`);
  await page.mouse.wheel(0, 300);
  await page.waitForTimeout(6000);
  assert.equal(posthog.received.length, before, `after No thanks, nothing more is sent (extra: ${posthog.received.slice(before).map((item) => `${item.path} ${item.body.slice(0, 300)}`).join(' | ')})`);
});

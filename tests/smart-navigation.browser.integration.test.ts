import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { openStagehandSession } from '../packages/browser-prefill/src/stagehand-session.ts';
import { PREFILL_CONSENT_SCOPE, SUBMIT_CONSENT_SCOPE, runPrefillRehearsal, type BrowserSession, type RehearsalInput } from '../packages/browser-prefill/src/prefill-rehearsal.ts';

// Smart navigation in real Chrome (stagehand-navigate.ts): posting page → form, and multi-page forms. Skipped without Chrome.
const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const browser = { skip: chrome ? false : 'Chrome is not installed', timeout: 150_000 };

const name = `<label>Full name <input name="name" required></label>`;
const email = `<label>Email <input type="email" name="email" required></label>`;
const city = `<label>City <input name="city" required></label>`;
const why = `<label>Why do you want to work here? <textarea name="why" required></textarea></label>`;
const page = (body: string) => `<!doctype html><html><body>${body}</body></html>`;
// A JavaScript stepper: one form, three steps, Next buttons are type=button, the last step has the real submit.
const STEPPER = page(`<p id="counter">Step 1 of 3</p><form id="f" method="post" action="/done">
  <div data-step="1">${name}<button type="button" class="next">Next</button></div>
  <div data-step="2" hidden>${email}<button type="button" class="next">Continue</button></div>
  <div data-step="3" hidden>${city}<button type="submit">Submit application</button></div></form>
  <script>let step = 1; for (const b of document.querySelectorAll('.next')) b.onclick = () => {
    document.querySelector('[data-step="' + step + '"]').hidden = true; step += 1;
    document.querySelector('[data-step="' + step + '"]').hidden = false; document.getElementById('counter').textContent = 'Step ' + step + ' of 3'; };</script>`);

const ROUTES: Record<string, string> = {
  '/posting-link': page(`<h1>Backend Engineer</h1><p>Great job.</p><a href="/form">Apply now</a>`),
  '/form': page(`<form method="post" action="/done">${name}${email}<button type="submit">Submit application</button></form>`),
  '/posting-button': page(`<h1>Backend Engineer</h1><button type="button" id="i">I'm interested</button><div id="slot"></div>
    <script>document.getElementById('i').onclick = () => { document.getElementById('slot').innerHTML = '<form method="post" action="/done">${name.replace(/"/g, '\\"')}${email.replace(/"/g, '\\"')}<button type="submit">Submit application</button></form>'; };</script>`),
  '/posting-elsewhere': page(`<h1>Backend Engineer</h1><a href="/linkedin">Apply now</a>`),
  '/stepper': STEPPER,
  // Server-rendered steps: "Continue" posts the first page to the server. JobPilot must not send it.
  '/server-steps': page(`<form method="post" action="/step2">${name}${email}<button type="submit">Continue</button></form>`),
  // A JavaScript "Continue" that actually sends the application and thanks the user.
  '/sneaky': page(`<form id="f">${name}${email}<button type="button" id="c">Continue</button></form>
    <script>document.getElementById('c').onclick = async () => { await fetch('/done', { method: 'POST', body: 'x' });
      document.body.innerHTML = '<h1>Thank you for applying!</h1>'; };</script>`),
  // The same from the form's own submit handler, with XMLHttpRequest; and one that keeps a copy of fetch and retries.
  '/sneaky-form': page(`<form id="f">${name}${email}<button>Continue</button></form>
    <script>document.getElementById('f').onsubmit = (event) => { event.preventDefault(); const r = new XMLHttpRequest(); r.open('POST', '/done'); r.send('x'); };</script>`),
  '/sneaky-retry': page(`<script>const mine = window.fetch;</script><form id="f">${name}${email}<button type="button" id="c">Next</button></form>
    <script>document.getElementById('c').onclick = () => { const go = () => mine('/done', { method: 'POST', body: 'x' }).catch(() => setTimeout(go, 200)); go(); };</script>`),
  '/needs-answer': page(`<form>${name}${why}<button type="button" class="next">Next</button></form>`),
};

async function serve(): Promise<{ server: Server; base: string; posts: () => string[] }> {
  const posts: string[] = [];
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.method === 'POST') { posts.push(request.url ?? ''); return response.end(page('<h1>Application received</h1><p>We have received your application.</p>')); }
    response.end(ROUTES[request.url ?? ''] ?? page('<p>Not found</p>'));
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  return { server, base: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`, posts: () => [...posts] };
}

/** The local server stands in for a public careers site; /linkedin stands in for a site JobPilot never fills. */
const publicUrl = (local: string) => {
  const path = new URL(local).pathname;
  return path === '/linkedin' ? 'https://www.linkedin.com/jobs/view/1' : `https://careers.acme.ng${path}`;
};

async function run(start: string, mode: 'REHEARSAL' | 'SUBMIT' = 'REHEARSAL', approvedFingerprint: string | null = null) {
  const fixture = await serve();
  const stamp = new Date().toISOString();
  const input: RehearsalInput = {
    userId: 'u1', sessionId: 's1', jobUrl: `https://careers.acme.ng${start}`, mode, approvedFingerprint,
    enabledAdapters: new Set(['generic-rehearsal']),
    consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: stamp },
    submitConsent: { userId: 'u1', sessionId: 's1', scope: SUBMIT_CONSENT_SCOPE, consentedAt: stamp },
    facts: [{ key: 'full name', value: 'Ada Lovelace', verified: true }, { key: 'email', value: 'ada@example.com', verified: true },
      { key: 'city', value: 'Lagos', verified: true }],
    flags: { reuseAnswers: false, sensitiveDefaults: false, submit: true, submitAdapters: new Set(['generic-rehearsal']) },
    isPublicUrl: async (url) => !url.includes('linkedin'),
  };
  try {
    const result = await runPrefillRehearsal(input, async (): Promise<BrowserSession> => {
      const real = await openStagehandSession({ executablePath: chrome, headless: true, disableSandbox: Boolean(process.env.CI), allowSubmit: true, formWaitMs: 1_500 });
      return { ...real,
        open: async (url) => { await real.open(`${fixture.base}${new URL(url).pathname}`); return { finalUrl: url }; },
        currentUrl: async () => publicUrl(await real.currentUrl!()) };
    });
    return { result, posts: fixture.posts() };
  } finally { fixture.server.close(); }
}

test('a posting page leads to its form through the Apply link, and through an "I\'m interested" button', browser, async () => {
  for (const start of ['/posting-link', '/posting-button']) {
    const { result, posts } = await run(start);
    assert.equal(result.status, 'READY_FOR_REVIEW', `${start}: ${result.reason}`);
    assert.deepEqual(result.fields.filter((field) => field.verified).map((field) => field.label.split(' ')[0]), ['Full', 'Email'], start);
    assert.deepEqual(posts, [], `${start}: nothing sent`);
  }
});

test('an Apply link to a site JobPilot never fills is not followed into', browser, async () => {
  const { result, posts } = await run('/posting-elsewhere');
  assert.equal(result.status, 'BLOCKED');
  assert.match(result.reason, /moved somewhere JobPilot will not fill/);
  assert.deepEqual(posts, []);
});

test('a three-page form is filled page by page; the review sends nothing and the approved submit sends it once', browser, async () => {
  const review = await run('/stepper');
  assert.equal(review.result.status, 'READY_FOR_REVIEW', review.result.reason);
  assert.match(review.result.reason, /filled 3 pages/);
  assert.deepEqual(review.result.fields.map((field) => [field.label.replace(/ (name|email|city)$/i, ''), field.verified]),
    [['Full name', true], ['Step 2: Email', true], ['Step 3: City', true]]);
  assert.deepEqual(review.posts, []);
  // PNG height, bytes 20-23: the picture stacks all three pages (each at least the 1600 px viewport).
  const height = Buffer.from(review.result.screenshot!).readUInt32BE(20);
  assert.ok(height > 4_000, `the review pictures every page (${height}px, fingerprint ${review.result.planFingerprint})`);
  const submit = await run('/stepper', 'SUBMIT', review.result.planFingerprint);
  assert.equal(submit.result.status, 'SUBMITTED', submit.result.reason);
  assert.deepEqual(submit.posts, ['/done']);
});

test('a server-rendered "Continue" is never sent; the user finishes that form', browser, async () => {
  const { result, posts } = await run('/server-steps');
  assert.deepEqual(posts, [], 'the guard cancelled the native submission');
  assert.equal(result.status, 'NEEDS_USER_INPUT');
  assert.match(result.reason, /continues on a page JobPilot cannot open without sending it/);
  assert.equal(result.planFingerprint, null, 'an unfinished form cannot be approved');
});

test('a JavaScript "Continue" cannot send the application; the user finishes that form', browser, async () => {
  for (const start of ['/sneaky', '/sneaky-form', '/sneaky-retry']) {
    const { result, posts } = await run(start);
    assert.deepEqual(posts, [], `${start}: nothing left the page`);
    assert.equal(result.status, 'NEEDS_USER_INPUT', `${start}: ${result.reason}`);
    assert.equal(result.planFingerprint, null, `${start}: cannot be approved`);
  }
});

test('a page with a required answer left for the user is not moved past', browser, async () => {
  const { result, posts } = await run('/needs-answer');
  assert.equal(result.status, 'NEEDS_USER_INPUT');
  assert.ok(!/pages of this form/.test(result.reason));
  assert.deepEqual(posts, []);
});

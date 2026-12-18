import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { StepChooser, StepQuestion } from '../packages/step-chooser/src/decision-model.ts';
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
    <script>document.getElementById('i').onclick = () => { document.getElementById('slot').innerHTML = ${JSON.stringify(`<form method="post" action="/done">${name}${email}<button type="submit">Submit application</button></form>`)}; };</script>`),
  '/posting-untyped': page(`<h1>Backend Engineer</h1><button id="i">I'm interested</button><div id="slot"></div>
    <script>document.getElementById('i').onclick = () => { document.getElementById('slot').innerHTML = ${JSON.stringify(`<form method="post" action="/done">${name}${email}<button type="submit">Submit application</button></form>`)}; };</script>`),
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
  // No rule matches: an oddly named Next, buttons that must never be offered, and the user's name in the heading.
  '/odd-next': page(`<h1>Hi Ada, about you</h1><form id="f"><div id="one">${name}${email}</div><div id="two" hidden>${city}<button type="submit" id="send" hidden>Submit application</button></div>
    <button type="button" id="go">On to your location</button><button type="button">Delete my draft</button><button type="button">Sign in with LinkedIn</button></form><button type="button">Read our blog</button>
    <script>document.getElementById('go').onclick = () => { document.getElementById('one').hidden = true; document.getElementById('two').hidden = false; document.getElementById('go').hidden = true; document.getElementById('send').hidden = false; };</script>`),
  // The button becomes something else while the model is thinking.
  '/switching': page(`<form id="f">${name}${email}<button type="button" id="go">On to your location</button></form>
    <script>setInterval(() => { if (document.querySelector('[data-jobpilot-choice]')) document.getElementById('go').innerText = 'Pay now'; }, 20);
    document.getElementById('go').onclick = () => { document.body.innerHTML = '<input name="clicked">'; };</script>`),
  '/last-page': page(`<form>${name}${email}<button type="button">Preview as employer</button><button type="submit">Submit application</button></form>`),
  '/odd-sneaky': page(`<form id="f">${name}${email}<button type="button" id="c">On to your location</button></form>
    <script>document.getElementById('c').onclick = () => fetch('/done', { method: 'POST', body: 'x' });</script>`),
  '/two-jobs': page(`<h1>Open roles</h1><ul><li><h3>Cook</h3><a href="/posting-link">Apply now</a></li><li><h3>Backend Engineer</h3><a href="/form">Apply now</a></li></ul>`),
  // Wellfound: the job's Apply button twice, and one for each similar job.
  '/similar-jobs': page(`<h1>Backend Engineer</h1><button>Apply Now</button><p>Great job.</p><button>Apply Now</button><h2>Similar jobs</h2><h3>Cook</h3><button>Apply</button>`),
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

async function run(start: string, mode: 'REHEARSAL' | 'SUBMIT' = 'REHEARSAL', approvedFingerprint: string | null = null, chooseStep?: StepChooser) {
  const fixture = await serve();
  const stamp = new Date().toISOString();
  const input: RehearsalInput = {
    userId: 'u1', sessionId: 's1', jobUrl: `https://careers.acme.ng${start}`, mode, approvedFingerprint, chooseStep,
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
  for (const start of ['/posting-link', '/posting-button', '/posting-untyped']) {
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

test('with several Apply links or buttons it does not guess, and says what to do instead', browser, async () => {
  for (const path of ['/two-jobs', '/similar-jobs']) {
    const { result } = await run(path);
    assert.equal(result.status, 'FAILED', path);
    assert.match(result.reason, /several Apply buttons/, path);
  }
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

/** A stand-in for the user's decision model: picks the option matching `want` and keeps what it was asked. */
const model = (want: RegExp, delayMs = 0) => {
  const asked: StepQuestion[] = [];
  const choose: StepChooser = async (question) => {
    asked.push(question);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    const index = question.options.findIndex((option) => want.test(option));
    return index < 0 ? null : index;
  };
  return { asked, choose };
};

test("the user's decision model picks an unusual Next button, from safe ones only, without seeing their details", browser, async () => {
  const without = await run('/odd-next');
  assert.ok(!/pages of this form/.test(without.result.reason), 'the fixed rules alone stop on the first page');
  const ai = model(/location/);
  const { result, posts } = await run('/odd-next', 'REHEARSAL', null, ai.choose);
  assert.match(result.reason, /filled 2 pages.*Your AI chose "On to your location"/, result.reason);
  assert.equal(result.status, 'READY_FOR_REVIEW');
  assert.deepEqual(ai.asked.map(({ options }) => options), [['On to your location', 'Read our blog']], 'asked once; nothing unsafe offered; not on the last page');
  assert.doesNotMatch(JSON.stringify(ai.asked), /ada|lovelace|lagos/i);
  assert.deepEqual(posts, []);
});

test('a picked button that changed is not clicked, and a picked button still cannot send', browser, async () => {
  const switching = await run('/switching', 'REHEARSAL', null, model(/location/, 300).choose);
  assert.equal(switching.result.fields.length, 2, 'still on the first page');
  assert.ok(!/Your AI chose/.test(switching.result.reason));
  const sneaky = await run('/odd-sneaky', 'REHEARSAL', null, model(/location/).choose);
  assert.deepEqual(sneaky.posts, []);
  assert.equal(sneaky.result.planFingerprint, null);
});

test('the model is not asked on the last page, and tells two Apply links apart by their job', browser, async () => {
  const last = model(/Preview/);
  await run('/last-page', 'REHEARSAL', null, last.choose);
  assert.equal(last.asked.length, 0);
  const jobs = model(/Backend/);
  const { result } = await run('/two-jobs', 'REHEARSAL', null, jobs.choose);
  assert.deepEqual(jobs.asked[0]!.options, ['Apply now (under: Cook)', 'Apply now (under: Backend Engineer)']);
  assert.equal(result.fields.length, 2, result.reason);
});

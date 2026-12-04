import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStagehandSession } from '../packages/browser-prefill/src/stagehand-session.ts';
import { PREFILL_CONSENT_SCOPE, SUBMIT_CONSENT_SCOPE, runPrefillRehearsal, type BrowserSession } from '../packages/browser-prefill/src/prefill-rehearsal.ts';

// Real Chrome through Stagehand's local driver. Skipped when no Chrome is installed.
const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));

// A Lever-shaped application form, including the traps: a hidden honeypot, a sensitive question,
// a declaration checkbox and a submit button that must never be pressed.
const FORM = `<!doctype html><html><body>
<form id="application-form" action="/submitted" method="post">
  <label for="name">Full name</label><input id="name" name="name" required>
  <label>Email <input type="email" name="email" required></label>
  <label>Phone <input type="tel" name="phone"></label>
  <label>LinkedIn URL <input type="url" name="urls[LinkedIn]"></label>
  <label>Resume/CV <input type="file" name="resume" required></label>
  <label>Country <select name="country"><option value="">Select</option><option value="NG">Nigeria</option><option value="GH">Ghana</option></select></label>
  <label>Will you now or in the future require visa sponsorship? <input name="cards[visa]" required></label>
  <label><input type="checkbox" name="consent" required> I confirm this information is accurate</label>
  <input type="text" name="honeypot" style="display:none">
  <button type="submit">Submit application</button>
</form></body></html>`;

async function serve(): Promise<{ server: Server; url: string; submissions: () => number }> {
  let submissions = 0;
  const server = createServer((request, response) => {
    if (request.method === 'POST') submissions += 1;
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end(FORM);
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { server, url: `http://127.0.0.1:${port}/`, submissions: () => submissions };
}

test('Stagehand session rehearses a real form in Chrome without submitting', { skip: chrome ? false : 'Chrome is not installed', timeout: 90_000 }, async () => {
  const fixture = await serve();
  const dir = mkdtempSync(join(tmpdir(), 'jobpilot-prefill-'));
  const resumePath = join(dir, 'Ada-Lovelace-CV.pdf');
  writeFileSync(resumePath, '%PDF-1.4\n% test file\n');
  const leverUrl = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
  try {
    const run = await runPrefillRehearsal({
      userId: 'u1', sessionId: 's1', jobUrl: leverUrl,
      consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: new Date().toISOString() },
      enabledAdapters: new Set(['lever-rehearsal']),
      facts: [
        { key: 'full name', value: 'Ada Lovelace', verified: true },
        { key: 'email', value: 'ada@example.com', verified: true },
        { key: 'phone', value: '+234 800 000 0000', verified: false },
        { key: 'linkedin', value: 'https://linkedin.com/in/ada', verified: true },
        { key: 'country', value: 'Nigeria', verified: true },
      ],
      materials: { resumePath },
    }, async () => {
      // Real browser, but the public Lever URL is served from the local fixture.
      // CI runners (like the existing browser e2e) cannot always provide Chrome's sandbox.
      const real = await openStagehandSession({ executablePath: chrome, headless: true, disableSandbox: Boolean(process.env.CI) });
      const session: BrowserSession = { ...real, open: async () => { await real.open(fixture.url); return { finalUrl: `${leverUrl}/apply` }; } };
      return session;
    });

    assert.equal(run.submitted, false);
    assert.equal(fixture.submissions(), 0, 'the form must never be posted');
    assert.equal(run.status, 'NEEDS_USER_INPUT'); // visa question and declaration are the candidate's
    const by = (fragment: string) => run.fields.find((field) => field.label.toLowerCase().includes(fragment))!;
    assert.deepEqual([by('full name').filled, by('full name').verified], [true, true]);
    assert.equal(by('email').verified, true);
    assert.equal(by('linkedin').verified, true);
    assert.equal(by('country').verified, true);
    assert.equal(by('resume').verified, true);
    assert.equal(by('phone').status, 'NEEDS_USER_INPUT'); // unconfirmed fact
    assert.equal(by('visa').filled, false);
    assert.equal(by('confirm').filled, false);
    assert.ok(!run.fields.some((field) => field.label.includes('honeypot')), 'hidden fields are not listed');
    assert.ok(run.screenshot && run.screenshot.length > 1000);
  } finally {
    fixture.server.close();
  }
});

// Autopilot submit against a real browser: exactly one POST, and only a confirmation page counts.
const SUBMIT_FORM = `<!doctype html><html><body><form method="post" action="/submit">
  <label>Full name <input name="name" required></label><label>Email <input type="email" name="email" required></label>
  <button type="submit">Submit application</button></form></body></html>`;

async function serveSubmitForm(reply: 'THANKS' | 'SAME_FORM'): Promise<{ server: Server; url: string; posts: () => number }> {
  let posts = 0;
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.method === 'POST') { posts += 1; request.resume(); response.end(reply === 'THANKS' ? '<h1>Thank you for applying!</h1>' : SUBMIT_FORM); return; }
    response.end(SUBMIT_FORM);
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  return { server, url: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`, posts: () => posts };
}

for (const [reply, expected] of [['THANKS', 'SUBMITTED'], ['SAME_FORM', 'SUBMISSION_UNKNOWN']] as const) {
  test(`autopilot submit in Chrome: ${reply} page → ${expected}, one POST`, { skip: chrome ? false : 'Chrome is not installed', timeout: 90_000 }, async () => {
    const fixture = await serveSubmitForm(reply);
    const leverUrl = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
    const stamp = new Date().toISOString();
    try {
      const run = await runPrefillRehearsal({
        userId: 'u1', sessionId: 's1', jobUrl: leverUrl, mode: 'SUBMIT',
        flags: { reuseAnswers: false, sensitiveDefaults: false, submit: true, submitAdapters: new Set(['lever-rehearsal']), atsLogin: false },
        consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: stamp },
        submitConsent: { userId: 'u1', sessionId: 's1', scope: SUBMIT_CONSENT_SCOPE, consentedAt: stamp },
        enabledAdapters: new Set(['lever-rehearsal']),
        facts: [{ key: 'full name', value: 'Ada Lovelace', verified: true }, { key: 'email', value: 'ada@example.com', verified: true }],
      }, async () => {
        const real = await openStagehandSession({ executablePath: chrome, headless: true, disableSandbox: Boolean(process.env.CI), allowSubmit: true });
        return { ...real, open: async () => { await real.open(fixture.url); return { finalUrl: `${leverUrl}/apply` }; } };
      });
      assert.equal(run.status, expected, run.reason);
      assert.equal(run.submitted, expected === 'SUBMITTED');
      assert.equal(fixture.posts(), 1, 'exactly one submission');
    } finally { fixture.server.close(); }
  });
}

test('stored login in Chrome: signs in with the stored login, then fills the form behind it', { skip: chrome ? false : 'Chrome is not installed', timeout: 90_000 }, async () => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.method === 'POST' && request.url === '/login') {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => { seen.push(body); response.writeHead(303, { location: '/form' }); response.end(); });
      return;
    }
    if (request.url === '/form') { response.end('<form><label>Email <input type="email" name="email" required></label><button type="submit">Submit application</button></form>'); return; }
    response.end('<form method="post" action="/login"><label>Email <input type="email" name="user"></label><label>Password <input type="password" name="pass"></label><button type="submit">Sign in</button></form>');
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`;
  const leverUrl = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
  try {
    const run = await runPrefillRehearsal({
      userId: 'u1', sessionId: 's1', jobUrl: leverUrl, enabledAdapters: new Set(['lever-rehearsal']),
      flags: { reuseAnswers: false, sensitiveDefaults: false, submit: false, submitAdapters: new Set(), atsLogin: true },
      consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: new Date().toISOString() },
      facts: [{ key: 'email', value: 'ada@example.com', verified: true }],
      loginFor: async () => ({ username: 'ada@example.com', password: 'p@ss word' }),
    }, async () => {
      const real = await openStagehandSession({ executablePath: chrome, headless: true, disableSandbox: Boolean(process.env.CI), allowLogin: true });
      return { ...real, open: async () => { await real.open(url); return { finalUrl: `${leverUrl}/apply` }; } };
    });
    assert.equal(run.status, 'READY_FOR_REVIEW', run.reason);
    assert.deepEqual(seen, ['user=ada%40example.com&pass=p%40ss+word']);
    assert.equal(run.fields[0].verified, true);
  } finally { server.close(); }
});

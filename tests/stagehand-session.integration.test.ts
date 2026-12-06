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
        flags: { reuseAnswers: false, sensitiveDefaults: false, submit: true, submitAdapters: new Set(['lever-rehearsal']) },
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


// An Ashby-shaped form: a resume-parsing upload pane, yes/no button questions and a plain text field.
const ASHBY_FORM = `<!doctype html><html><body><div class="ashby-application-form-container">
  <div class="ashby-application-form-autofill-pane"><label>Autofill from resume <input type="file" name="autofill"></label></div>
  <div class="ashby-application-form-field-entry"><label for="n">Name *</label><input id="n" name="_systemfield_name" required></div>
  <div class="ashby-application-form-field-entry"><label for="e">Email *</label><input id="e" type="email" name="_systemfield_email" required></div>
  <div class="ashby-application-form-field-entry"><label>Are you able to work in our Lagos office? *</label>
    <div><button type="button" onclick="this.setAttribute('aria-pressed','true')">Yes</button><button type="button" onclick="this.setAttribute('aria-pressed','true')">No</button></div></div>
  <div class="ashby-application-form-field-entry"><label>Resume *<input type="file" name="_systemfield_resume" required></label></div>
  <button type="submit">Submit Application</button></div></body></html>`;

test('Ashby-style form in Chrome: yes/no buttons are listed but never pressed; the autofill pane is skipped', { skip: chrome ? false : 'Chrome is not installed', timeout: 90_000 }, async () => {
  let posts = 0;
  const server = createServer((request, response) => { if (request.method === 'POST') posts++; response.setHeader('content-type', 'text/html; charset=utf-8'); response.end(ASHBY_FORM); }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`;
  const ashby = 'https://jobs.ashbyhq.com/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
  const dir = mkdtempSync(join(tmpdir(), 'jobpilot-ashby-'));
  const resumePath = join(dir, 'cv.pdf');
  writeFileSync(resumePath, '%PDF-1.4\n% test\n');
  try {
    const run = await runPrefillRehearsal({
      userId: 'u1', sessionId: 's1', jobUrl: ashby,
      consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: new Date().toISOString() },
      enabledAdapters: new Set(['ashby-rehearsal']),
      facts: [{ key: 'email', value: 'ada@example.com', verified: true }, { key: 'name', value: 'Ada Lovelace', verified: true }],
      materials: { resumePath },
    }, async () => {
      const real = await openStagehandSession({ executablePath: chrome, headless: true, disableSandbox: Boolean(process.env.CI) });
      return { ...real, open: async () => { await real.open(url); return { finalUrl: `${ashby}/application` }; } };
    });
    const by = (fragment: string) => run.fields.find((field) => field.label.toLowerCase().includes(fragment));
    assert.equal(by('lagos office')?.kind, 'radio', 'the yes/no question is listed');
    assert.equal(by('lagos office')?.status, 'NEEDS_USER_INPUT');
    assert.equal(by('lagos office')?.filled, false);
    assert.equal(by('autofill from resume')?.status, 'SKIPPED');
    assert.equal(by('autofill from resume')?.filled, false);
    assert.equal(by('resume *')?.verified, true, 'the real resume field gets the CV');
    assert.equal(by('email')?.verified, true);
    assert.equal(by('name')?.verified, true);
    assert.equal(run.status, 'NEEDS_USER_INPUT');
    assert.equal(posts, 0, 'nothing was submitted');
    // The browser port has no click operation at all (see "the browser port exposes no way to click or submit").
  } finally { server.close(); }
});

// A form that rebuilds itself the first time a field gets focus, like a React page hydrating late.
const rerenderForm = (reorder: boolean) => `<!doctype html><html><body><div id="root"></div><script>
const fields = [['name','Full name'],['email','Email'],['phone','Phone']];
const render = (list) => { document.getElementById('root').innerHTML = list.map(([id, label]) => '<label for="' + id + '">' + label + '</label><input id="' + id + '">').join(''); };
render(fields);
let done = false;
document.addEventListener('focusin', () => { if (done) return; done = true; setTimeout(() => render(${reorder ? 'fields.slice().reverse()' : 'fields'}), 0); });
</script></body></html>`;

for (const reorder of [false, true]) {
  test(`a form that re-renders while filling: ${reorder ? 're-ordered fields are left for the user' : 'same order is re-tagged and filled'}`,
    { skip: chrome ? false : 'Chrome is not installed', timeout: 90_000 }, async () => {
      const server = createServer((_request, response) => { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end(rerenderForm(reorder)); }).listen(0, '127.0.0.1');
      await new Promise((resolve) => server.once('listening', resolve));
      const address = server.address();
      const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`;
      const lever = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
      try {
        const run = await runPrefillRehearsal({
          userId: 'u1', sessionId: 's1', jobUrl: lever,
          consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: new Date().toISOString() },
          enabledAdapters: new Set(['lever-rehearsal']),
          facts: [{ key: 'full name', value: 'Ada Lovelace', verified: true }, { key: 'email', value: 'ada@example.com', verified: true }, { key: 'phone', value: '+234 800', verified: true }],
        }, async () => {
          const real = await openStagehandSession({ executablePath: chrome, headless: true, disableSandbox: Boolean(process.env.CI) });
          return { ...real, open: async () => { await real.open(url); return { finalUrl: `${lever}/apply` }; } };
        });
        const by = (label: string) => run.fields.find((field) => field.label.startsWith(label))!;
        // Whatever happened, every value that reads back as filled sits in the field it was planned for.
        for (const field of run.fields) {
          if (field.verified && field.source?.type === 'FACT') {
            for (const word of field.source.key.split(' ')) assert.ok(field.label.toLowerCase().includes(word), `${field.source.key} went into "${field.label}"`);
          }
        }
        // The re-render wipes the value typed before it; that is reported, not hidden.
        assert.equal(by('Full name').verified, false);
        assert.equal(by('Email').verified, true, 'Email sits in the middle, so it keeps its place either way');
        if (!reorder) assert.equal(by('Phone').verified, true, 'same order: re-tagged and filled');
        else assert.equal(by('Phone').filled, false, 're-ordered: Phone now sits where Full name was, so nothing is written there');
      } finally { server.close(); }
    });
}

test('a widget that rewrites its own label (phone with a country picker) is still the same field', { skip: chrome ? false : 'Chrome is not installed', timeout: 90_000 }, async () => {
  const html = `<!doctype html><html><body>
    <label for="phone" id="phone-label">Phone</label><input id="phone" name="phone" type="tel">
    <script>document.getElementById('phone').addEventListener('focus', () => { document.getElementById('phone-label').textContent = 'Phone 🇳🇬 +234'; });</script></body></html>`;
  const server = createServer((_request, response) => { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end(html); }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`;
  const lever = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
  try {
    const run = await runPrefillRehearsal({
      userId: 'u1', sessionId: 's1', jobUrl: lever,
      consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: new Date().toISOString() },
      enabledAdapters: new Set(['lever-rehearsal']), facts: [{ key: 'phone', value: '+234 800 000 0000', verified: true }],
    }, async () => {
      const real = await openStagehandSession({ executablePath: chrome, headless: true, disableSandbox: Boolean(process.env.CI) });
      return { ...real, open: async () => { await real.open(url); return { finalUrl: `${lever}/apply` }; } };
    });
    assert.equal(run.fields[0].verified, true, 'same name and id, so the label change does not block it');
  } finally { server.close(); }
});

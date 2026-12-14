import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { openStagehandSession } from '../packages/browser-prefill/src/stagehand-session.ts';
import { PREFILL_CONSENT_SCOPE, SUBMIT_CONSENT_SCOPE, runPrefillRehearsal, type RehearsalInput } from '../packages/browser-prefill/src/prefill-rehearsal.ts';
import { normalizeQuestion } from '../packages/application-answers/src/answers.ts';

// Every way job forms ask for a choice, in real Chrome, through to the submit. Skipped without Chrome.
const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const browser = { skip: chrome ? false : 'Chrome is not installed', timeout: 150_000 };
const lever = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';

const FORM = `<!doctype html><html><body><form id="form">
  <label for="name">Full name *</label><input id="name" name="name" required>
  <fieldset><legend>Are you authorised to work here? *</legend>
    <label><input type="radio" name="auth" value="1"> Yes, without a visa</label><label><input type="radio" name="auth" value="0"> No</label></fieldset>
  <div class="ashby-application-form-field-entry"><label class="question-title">Can you work from our Lagos office? *</label>
    <button type="button" data-v="Yes">Yes</button><button type="button" data-v="No">No</button><input type="checkbox" name="office" style="position:absolute;opacity:0" tabindex="-1"></div>
  <fieldset><label>Which tools do you use daily? *</label>
    <label><input type="checkbox" name="t1"> Docker</label><label><input type="checkbox" name="t2"> Postgres</label><label><input type="checkbox" name="t3"> Excel</label></fieldset>
  <div><label id="src-label">How did you hear about this job? *</label>
    <button type="button" id="src" aria-haspopup="listbox" aria-labelledby="src-label">Select…</button><ul id="src-list" hidden><li role="option">LinkedIn</li><li role="option">A friend</li></ul></div>
  <label><input type="checkbox" name="privacy" required> I have read and accept the <a href="/privacy">privacy notice for applicants</a></label>
  <div><p>Do you have a driving licence?</p><label><input type="checkbox" name="licence"> Yes</label></div>
  <button type="button" id="send">SUBMIT APPLICATION</button></form>
  <a href="/elsewhere">Apply with LinkedIn</a>
  <div style="visibility:hidden;position:fixed;inset:0"><iframe src="https://newassets.hcaptcha.com/captcha/v1/none" style="width:100%;height:100%"></iframe></div>
  <script>
    for (const b of document.querySelectorAll('[data-v]')) b.onclick = () => { for (const o of document.querySelectorAll('[data-v]')) o.setAttribute('aria-pressed', String(o === b)); };
    const src = document.getElementById('src'), list = document.getElementById('src-list');
    src.onclick = () => { list.hidden = !list.hidden; };
    for (const o of list.children) o.onclick = () => { src.textContent = o.textContent; list.hidden = true; };
    document.getElementById('send').onclick = async () => {
      const form = document.getElementById('form');
      await fetch('/send', { method: 'POST', body: JSON.stringify({ ...Object.fromEntries(new FormData(form)), office: document.querySelector('[aria-pressed=true]')?.innerText, src: src.textContent }) });
      document.body.textContent = 'Thank you for applying!';
    };
  </script></body></html>`;

const ANSWERS = { 'Are you authorised to work here?': 'Yes', 'Can you work from our Lagos office?': 'No', 'Which tools do you use daily?': 'Docker\nPostgres',
  'How did you hear about this job?': 'A friend', 'I have read and accept the privacy notice for applicants': 'Yes' };

async function run(html: string, answers: Record<string, string>, extra: Partial<RehearsalInput> = {}) {
  const sent: string[] = [];
  const server = createServer((request, response) => {
    if (request.method !== 'POST') { response.setHeader('content-type', 'text/html; charset=utf-8'); return response.end(html); }
    let body = ''; request.on('data', (part) => { body += part; }).on('end', () => { sent.push(body); response.end('ok'); });
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`;
  try {
    const result = await runPrefillRehearsal({
      userId: 'u1', sessionId: 's1', jobUrl: lever, enabledAdapters: new Set(['lever-rehearsal']), facts: [{ key: 'full name', value: 'Ada Obi', verified: true }],
      consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: new Date().toISOString() },
      answers: Object.entries(answers).map(([question, answer]) => ({ question: normalizeQuestion(question), category: null, answer })),
      flags: { reuseAnswers: true, sensitiveDefaults: true, submit: true, submitAdapters: new Set(['lever-rehearsal']) }, ...extra,
    }, async () => {
      const real = await openStagehandSession({ executablePath: chrome, headless: true, allowSubmit: true, navigate: false, disableSandbox: Boolean(process.env.CI) });
      return { ...real, open: async () => { await real.open(url); return { finalUrl: `${lever}/apply` }; } };
    });
    return { result, sent };
  } finally { server.closeAllConnections(); server.close(); }
}

test('without answers every choice is left for the user, with the options it offers', browser, async () => {
  const { result, sent } = await run(FORM, {});
  assert.equal(result.status, 'NEEDS_USER_INPUT', result.reason); // and not stopped by the invisible hCaptcha frame
  const open = Object.fromEntries(result.fields.filter((field) => field.status === 'NEEDS_USER_INPUT').map((field) => [field.question, field.options]));
  assert.deepEqual(open, {
    'Are you authorised to work here? *': ['Yes, without a visa', 'No'],
    'Can you work from our Lagos office? *': ['Yes', 'No'],
    'Which tools do you use daily? *': ['Docker', 'Postgres', 'Excel'],
    'How did you hear about this job? *': ['LinkedIn', 'A friend'],
    'I have read and accept the privacy notice for applicants': ['Yes'],
  });
  assert.ok(result.fields.every((field) => field.kind === 'text' || !field.filled), 'no choice was made for the user');
  assert.deepEqual(sent, []);
});

test('the user\'s answers are chosen, and the approved form is sent once with exactly those', browser, async () => {
  const review = await run(FORM, ANSWERS);
  assert.equal(review.result.status, 'READY_FOR_REVIEW', JSON.stringify(review.result.fields));
  assert.deepEqual(review.sent, [], 'a review sends nothing');
  const submit = { mode: 'SUBMIT' as const, submitConsent: { userId: 'u1', sessionId: 's1', scope: SUBMIT_CONSENT_SCOPE as typeof SUBMIT_CONSENT_SCOPE, consentedAt: new Date().toISOString() } };
  const { result, sent } = await run(FORM, ANSWERS, { ...submit, approvedFingerprint: review.result.planFingerprint });
  assert.equal(result.status, 'SUBMITTED', result.reason);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0]), { name: 'Ada Obi', auth: '1', t1: 'on', t2: 'on', privacy: 'on', office: 'No', src: 'A friend' });
  // A different answer than the one reviewed is never sent.
  const changed = await run(FORM, { ...ANSWERS, 'How did you hear about this job?': 'LinkedIn' }, { ...submit, approvedFingerprint: review.result.planFingerprint });
  assert.match(changed.result.reason, /changed since you reviewed/);
  assert.deepEqual(changed.sent, []);
});

test('a check that is really shown stops the run', browser, async () => {
  const { result } = await run(FORM.replace('visibility:hidden;', ''), ANSWERS);
  assert.equal(result.status, 'BLOCKED');
  assert.match(result.reason, /verification check/);
});

test('the extension makes the same choices in the user\'s own page, and sends nothing', browser, async () => {
  const { chromium } = await import('playwright');
  const opened = await chromium.launch({ executablePath: chrome, args: process.env.CI ? ['--no-sandbox'] : [] });
  try {
    const page = await opened.newPage();
    let posts = 0;
    await page.route('**/*', (route) => { if (route.request().method() === 'POST') posts += 1; return route.request().url() === 'https://jobs.example.com/' ? route.fulfill({ contentType: 'text/html', body: FORM }) : route.abort(); });
    await page.goto('https://jobs.example.com/');
    await page.evaluate(readFileSync(new URL('../apps/extension/fill-form.js', import.meta.url), 'utf8') + ';void 0');
    const choose = (answers: Record<string, string>) => page.evaluate(`jobpilotChoose(${JSON.stringify(Object.entries(answers).map(([key, value]) => ({ key: normalizeQuestion(key), value })))})`);
    // General defaults never tick a box, and never answer a question that turns them around.
    assert.deepEqual(await choose({ 'privacy notice': 'Yes' }), []);
    assert.equal(await page.evaluate(`jobpilotMatch('Can you work here without sponsorship?', [{ key: 'sponsorship', value: 'No' }])`), null);
    assert.equal((await choose(ANSWERS) as unknown[]).length, 5);
    assert.deepEqual(await page.evaluate(() => ({ ...Object.fromEntries(new FormData(document.querySelector('form')!)), office: document.querySelector<HTMLElement>('[aria-pressed=true]')?.innerText, src: document.getElementById('src')!.textContent })),
      { name: '', auth: '1', t1: 'on', t2: 'on', privacy: 'on', office: 'No', src: 'A friend' });
    assert.deepEqual(await choose(ANSWERS), [], 'a second press changes nothing the user already has');
    assert.equal(posts, 0);
  } finally { await opened.close(); }
});

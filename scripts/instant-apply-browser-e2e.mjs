import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

const directory = mkdtempSync(join(tmpdir(), 'jobpilot-browser-e2e-'));
const userData = join(directory, 'chrome-profile');
const databasePath = join(directory, 'jobpilot.sqlite');
const storagePath = join(directory, 'private-cvs');
const port = await findFreePort();
const baseUrl = `http://127.0.0.1:${port}`;
const chromePath = findChromium();
let api;
let browser;
let socket;

function findChromium() {
  if (process.env.CHROME_BIN && existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  for (const command of ['google-chrome', 'chromium', 'chromium-browser']) {
    try {
      const path = execFileSync('sh', ['-lc', `command -v ${command}`], { encoding: 'utf8' }).trim();
      if (path) return path;
    } catch { /* try the Playwright-managed browser cache */ }
  }
  const cache = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(cache)) {
    for (const entry of readdirSync(cache)) {
      if (!entry.startsWith('chromium-')) continue;
      for (const candidate of [
        join(cache, entry, 'chrome-linux64', 'chrome'),
        join(cache, entry, 'chrome-linux', 'chrome'),
      ]) if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error('Chromium was not found. Install it with: pnpm dlx playwright@1.56.1 install chromium');
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('Could not allocate a port.'));
      const selected = address.port;
      server.close((error) => error ? reject(error) : resolve(selected));
    });
  });
}

async function waitFor(predicate, description, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await predicate();
      if (last) return last;
    } catch { /* the page or server may still be transitioning */ }
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}. Last value: ${String(last)}`);
}

async function createPageTarget(browserWebSocketUrl) {
  const browserSocket = new WebSocket(browserWebSocketUrl);
  await new Promise((resolve, reject) => {
    browserSocket.addEventListener('open', resolve, { once: true });
    browserSocket.addEventListener('error', reject, { once: true });
  });
  try {
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out creating the initial Chromium page target through CDP.')), 5_000);
      const onMessage = (event) => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) return;
        clearTimeout(timeout);
        browserSocket.removeEventListener('message', onMessage);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result.targetId);
      };
      browserSocket.addEventListener('message', onMessage);
      browserSocket.send(JSON.stringify({
        id: 1,
        method: 'Target.createTarget',
        params: { url: 'about:blank' },
      }));
    });
  } finally {
    browserSocket.close();
  }
}

try {
  api = spawn(process.execPath, ['--experimental-strip-types', 'apps/api/src/server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      ENABLE_DEV_AUTH: 'false',
      PORT: String(port),
      JOBPILOT_DB_PATH: databasePath,
      CV_STORAGE_DIR: storagePath,
      JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1',
      JOBPILOT_PREFILL_ADAPTERS: 'lever-rehearsal',
      JOBPILOT_TEST_PREFILL_FIXTURE: '1',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });

  await waitFor(async () => {
    if (api.exitCode !== null) throw new Error('JobPilot API exited before browser tests started.');
    try { return (await fetch(`${baseUrl}/health`)).status === 200; } catch { return false; }
  }, 'JobPilot API health');

  browser = spawn(chromePath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--remote-allow-origins=*',
    `--user-data-dir=${userData}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'inherit'] });

  // Let Chromium allocate its own debugging port to avoid a free-port race,
  // then read the authoritative port from the profile's DevToolsActivePort file.
  const activePortFile = join(userData, 'DevToolsActivePort');
  const activePortContents = await waitFor(() => {
    if (browser.exitCode !== null) throw new Error('Chromium exited before exposing its DevTools endpoint.');
    return existsSync(activePortFile) ? readFileSync(activePortFile, 'utf8') : false;
  }, 'Chromium DevToolsActivePort file', 20_000);
  const browserPort = Number(activePortContents.trim().split(/\r?\n/)[0]);
  if (!Number.isInteger(browserPort) || browserPort < 1) throw new Error('Chromium wrote an invalid DevTools port.');
  const endpoint = `http://127.0.0.1:${browserPort}`;
  const version = await waitFor(async () => {
    const response = await fetch(`${endpoint}/json/version`);
    return response.ok ? response.json() : false;
  }, 'Chromium DevTools endpoint');
  let pages = await waitFor(async () => {
    const response = await fetch(`${endpoint}/json/list`);
    return response.ok ? response.json() : false;
  }, 'Chromium target list');
  let targets = pages.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
  if (!targets) {
    // Use the browser-level CDP command instead of /json/new, which is disabled
    // or inconsistently exposed by some recent headless Chromium builds.
    const targetId = await createPageTarget(version.webSocketDebuggerUrl);
    targets = await waitFor(async () => {
      const response = await fetch(`${endpoint}/json/list`);
      if (!response.ok) return false;
      pages = await response.json();
      return pages.find((target) => target.id === targetId && target.type === 'page' && target.webSocketDebuggerUrl);
    }, 'Chromium page target created through CDP');
  }

  socket = new WebSocket(targets.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (!message.id) return;
    const callbacks = pending.get(message.id);
    if (!callbacks) return;
    pending.delete(message.id);
    if (message.error) callbacks.reject(new Error(message.error.message));
    else callbacks.resolve(message.result);
  });

  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });

  const evaluate = async (expression) => {
    const response = await cdp('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text);
    }
    return response.result?.value;
  };

  await cdp('Page.enable');
  await cdp('Runtime.enable');
  // Sign up through the real pages: create account → "check your email" → verify link → sign in.
  await cdp('Page.navigate', { url: `${baseUrl}/signup` });
  await waitFor(() => evaluate('document.readyState === "complete" && !!document.getElementById("signup")'), 'signup page');
  await evaluate(`(() => {
    document.getElementById('email').value = 'browser-e2e@example.test';
    document.getElementById('password').value = 'correct-horse-battery-42';
    document.getElementById('confirm').value = 'correct-horse-battery-43';
    document.getElementById('signup').requestSubmit();
    return true;
  })()`);
  assert.match(await evaluate(`document.getElementById('status').textContent`), /do not match/);
  await evaluate(`(() => { document.getElementById('confirm').value = 'correct-horse-battery-42'; document.getElementById('signup').requestSubmit(); return true; })()`);
  await waitFor(() => evaluate(`!document.getElementById('sent').hidden && !document.getElementById('dev').hidden`), 'check-your-email step with development link');
  const verifyHref = await evaluate(`document.getElementById('dev-link').getAttribute('href')`);
  assert.match(verifyHref, /^\/verify-email#token=/, 'the token travels in the URL fragment, never the query');
  await evaluate(`location.assign(document.getElementById('dev-link').href)`);
  await waitFor(() => evaluate(`location.pathname === '/verify-email' && !document.getElementById('done').hidden`), 'email verified');
  assert.equal(await evaluate('location.hash'), '', 'the token is removed from the address bar');
  // A spent link explains itself and offers a resend.
  await evaluate(`location.assign(${JSON.stringify(verifyHref)}); location.reload()`);
  await waitFor(() => evaluate(`!document.getElementById('resend').hidden && /invalid, expired or already used/.test(document.getElementById('status').textContent)`), 'spent link offers resend');

  // Signed out, the launcher sends you to sign in and back again with the job link kept.
  await cdp('Page.navigate', { url: `${baseUrl}/launch?url=https%3A%2F%2Fexample.com%2Fjobs%2Fkept` });
  await waitFor(() => evaluate('location.pathname === "/login" && document.readyState === "complete" && !!document.getElementById("login")'), 'signed-out launcher redirects to login');
  assert.match(await evaluate(`document.body.innerText`), /Create an account/);
  // The theme stylesheet loads under the strict CSP (style-src 'self'): the button gets the accent token.
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('#login button')).backgroundColor`), 'rgb(178, 138, 255)');
  assert.equal(await evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--jp-color-accent').trim()`), '#b28aff');

  await evaluate(`(() => {
    document.getElementById('email').value = 'browser-e2e@example.test';
    document.getElementById('password').value = 'correct-horse-battery-42';
    document.getElementById('login').requestSubmit();
    return true;
  })()`);
  await waitFor(() => evaluate(`location.pathname === '/launch'`), 'successful login redirect');
  await waitFor(() => evaluate(`document.getElementById('job-url')?.value === 'https://example.com/jobs/kept'`), 'job link kept through sign-in');

  // Required consent is enforced by the browser form before the intake request is sent.
  await evaluate(`(() => {
    const input = document.getElementById('job-url');
    input.value = 'https://example.com/jobs/success';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('consent').checked = false;
    document.getElementById('intake').requestSubmit();
    return !document.getElementById('consent').checkValidity() && location.pathname === '/launch';
  })()`).then((valid) => assert.equal(valid, true, 'launcher must require explicit consent'));

  // A valid URL can still fail extraction; the browser must show a safe failure state.
  await evaluate(`(() => {
    const input = document.getElementById('job-url');
    input.value = 'https://example.com/jobs/always-fail';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('consent').checked = true;
    document.getElementById('intake').requestSubmit();
    return true;
  })()`);
  await waitFor(() => evaluate(`location.pathname.startsWith('/instant-apply/sessions/')`), 'failure session navigation');
  const failureText = await waitFor(async () => {
    const value = await evaluate(`document.getElementById('status')?.textContent ?? ''`);
    return value.includes('could not extract') ? value : false;
  }, 'visible extraction failure');
  assert.match(failureText, /could not extract/i);

  // The success path uses the same authenticated intake API and the same session review page.
  await cdp('Page.navigate', { url: `${baseUrl}/launch` });
  await waitFor(() => evaluate(`location.pathname === '/launch' && document.readyState === 'complete'`), 'launcher after failure');
  await evaluate(`(() => {
    const input = document.getElementById('job-url');
    input.value = 'https://example.com/jobs/success';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('consent').checked = true;
    document.getElementById('intake').requestSubmit();
    return true;
  })()`);
  await waitFor(() => evaluate(`location.pathname.startsWith('/instant-apply/sessions/')`), 'successful session navigation');
  await waitFor(() => evaluate(`document.getElementById('status')?.textContent.includes('Status: EXTRACTED')`), 'extraction progress completion', 10_000);
  const reviewed = await evaluate(`({
    status: document.getElementById('status').textContent,
    details: document.getElementById('details').innerText,
    source: document.getElementById('source').getAttribute('href')
  })`);
  assert.match(reviewed.status, /EXTRACTED/);
  assert.match(reviewed.details, /Fixture Platform Engineer/);
  assert.match(reviewed.details, /Fixture Systems Ltd/);
  assert.equal(reviewed.source, 'https://example.com/jobs/success');

  // M3: the instant-preparation URL is a distinct entry label over the same session engine.
  await cdp('Page.navigate', { url: `${baseUrl}/prepare?url=https%3A%2F%2Fexample.com%2Fjobs%2Fsuccess` });
  await waitFor(() => evaluate(`location.pathname === '/prepare' && document.readyState === 'complete'`), 'instant-preparation launcher');
  assert.match(await evaluate(`document.querySelector('h1')?.textContent ?? ''`), /Prepare from a job link/);

  // M3: create and explicitly select a career profile before matching or generation.
  await cdp('Page.navigate', { url: `${baseUrl}/launch` });
  await waitFor(() => evaluate(`location.pathname === '/launch' && document.readyState === 'complete'`), 'analysis-first launcher');
  await evaluate(`(() => { document.getElementById('job-url').value='https://example.com/jobs/success'; document.getElementById('consent').checked=true; document.getElementById('intake').requestSubmit(); return true; })()`);
  await waitFor(() => evaluate(`location.pathname.startsWith('/instant-apply/sessions/')`), 'new analysis-first session');
  await waitFor(() => evaluate(`document.getElementById('status')?.textContent.includes('Status: EXTRACTED')`), 'second extraction completion', 10_000);
  await evaluate(`(() => { document.getElementById('profile-name').value='Software Engineer'; document.getElementById('create-profile').click(); })()`);
  await waitFor(() => evaluate(`!document.getElementById('profile-workspace').hidden`), 'created profile selected');

  // Shared fact selection and evidence confirmation are scoped to the selected profile.
  await evaluate(`(() => { document.getElementById('fact-key').value='skills'; document.getElementById('fact-value').value='TypeScript'; document.getElementById('fact-add').click(); })()`);
  await waitFor(() => evaluate(`document.querySelectorAll('#requirements li').length === 2 && [...document.querySelectorAll('#requirements li[data-index="0"] option')].some((option)=>option.value&&option.textContent.startsWith('skills:'))`), 'profile fact added and requirement list refreshed');
  await evaluate(`(() => { const select=document.querySelector('#requirements li[data-index="0"] select'); select.value=[...select.options].find((option)=>option.textContent.startsWith('skills:'))?.value ?? ''; document.querySelector('#requirements li[data-index="0"] button[data-action="have"]').click(); })()`);
  await waitFor(() => evaluate(`!!document.querySelector('#requirements li[data-index="0"] button[data-action="confirm-fact"]')`), 'linked but unconfirmed fact');
  await evaluate(`document.querySelector('#requirements li[data-index="0"] button[data-action="confirm-fact"]').click()`);
  await waitFor(() => evaluate(`document.querySelector('#requirements li[data-index="0"] .state')?.textContent.includes('VERIFIED_MATCH')`), 'confirmed profile fact');
  await evaluate(`document.querySelector('#requirements li[data-index="1"] button[data-action="gap"]').click()`);
  await waitFor(() => evaluate(`document.querySelector('#requirements li[data-index="1"] .state')?.textContent.includes('CONFIRMED_GAP')`), 'confirmed gap');

  // Matching is available without generation consent.
  await evaluate(`(() => { document.getElementById('keywords').value='systems'; document.getElementById('match').click(); })()`);
  const matched = await waitFor(async () => {
    const value = await evaluate(`document.getElementById('match-result').hidden ? '' : document.getElementById('match-result').innerText`);
    return value || null;
  }, 'match result');
  assert.match(matched, /Not in your profile\s+systems/);

  // Generation remains disabled until the candidate opts in globally and for this job.
  await evaluate(`(() => { document.getElementById('generation-budget').value='3'; document.getElementById('generation-enabled').checked=true; document.getElementById('generation-enabled').dispatchEvent(new Event('change')); })()`);
  await waitFor(async () => await evaluate(`fetch('/api/v1/generation-preference').then((r)=>r.json()).then((r)=>r.data.enabled===true)`), 'global generation opt-in');
  await waitFor(() => evaluate(`!document.getElementById('generation-enabled').disabled && !document.getElementById('grant-generation').disabled`), 'generation settings UI ready');
  await evaluate(`(() => { for(const input of document.querySelectorAll('.material-type')) input.checked=true; document.getElementById('grant-generation').click(); })()`);
  await waitFor(() => evaluate(`!document.getElementById('grant-generation').disabled`), 'generation consent request completion');
  const consentState = await evaluate(`document.getElementById('generation-status').textContent`);
  assert.match(consentState, /Permission active/, `Generation consent failed: ${await evaluate(`document.getElementById('prep-status').textContent`)}`);

  // Only allowed materials can be generated, and every result stays in review.
  await evaluate(`document.getElementById('draft').click()`);
  const drafted = await waitFor(async () => (await evaluate(`document.getElementById('draft-result').textContent`)) || null, 'cover letter draft');
  assert.match(drafted, /Fixture Platform Engineer opportunity at Fixture Systems Ltd/);
  await evaluate(`document.getElementById('cv').click()`);
  const cvText = await waitFor(async () => { const value = await evaluate(`document.getElementById('draft-result').textContent`); return value.startsWith('Tailored CV') ? value : null; }, 'tailored CV draft');
  assert.match(cvText, /skills: TypeScript\n  Supports: TypeScript services in production/);
  await evaluate(`(() => { document.getElementById('questions').value='Do you use TypeScript?\\nWhat salary do you expect?'; document.getElementById('answers').click(); })()`);
  const answersText = await waitFor(async () => { const value = await evaluate(`document.getElementById('draft-result').textContent`); return value.startsWith('Q:') ? value : null; }, 'screening answers');
  assert.match(answersText, /Q: Do you use TypeScript\?\nA: Based on my profile: TypeScript\./);
  assert.match(answersText, /Q: What salary do you expect\?\nA: \[Needs your input: Sensitive/);

  // Handoff requires approval and rejects material provenance from a different profile version.
  const prepText = () => evaluate(`document.getElementById('prep-status').textContent`);
  await waitFor(async () => (await evaluate(`document.querySelectorAll('#materials li').length`)) === 3 || null, 'session drafts listed');
  await evaluate(`(() => { document.getElementById('handoff-consent').checked=true; document.getElementById('handoff').click(); })()`);
  await waitFor(async () => /Approve at least one draft first/.test(await prepText()) || null, 'handoff refused without approval');
  await evaluate(`document.querySelector('#materials li button[data-review="APPROVED"]').click()`);
  await waitFor(async () => (await evaluate(`document.querySelectorAll('#materials li button[data-review="APPROVED"]').length`)) === 2 || null, 'one draft approved');
  await evaluate(`document.getElementById('handoff').click()`);
  await waitFor(async () => /submit only after checking every field/i.test(await prepText()) || null, 'handoff accepted after approval');

  // Prefill rehearsal: needs explicit consent, runs on the worker, shows the report and screenshot, never submits.
  await evaluate(`(() => { document.getElementById('prefill-url').value='https://jobs.lever.co/fixture/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b'; document.getElementById('prefill').click(); })()`);
  await waitFor(async () => /fill a copy of the form without submitting/i.test(await prepText()) || null, 'rehearsal refused without consent');
  await evaluate(`(() => { document.getElementById('prefill-consent').checked=true; document.getElementById('prefill').click(); })()`);
  const rehearsal = await waitFor(async () => { const value = await evaluate(`document.getElementById('prefill-status').textContent`); return /Needs your answers/.test(value) ? value : null; }, 'rehearsal report', 15_000);
  assert.match(rehearsal, /Nothing is ever submitted/);
  const rehearsalFields = await evaluate(`[...document.querySelectorAll('#prefill-fields li')].map((item) => item.textContent)`);
  assert.equal(rehearsalFields.length, 3);
  // This profile only has a skills fact, so name and email are left for the candidate rather than guessed.
  assert.ok(rehearsalFields.some((text) => /Full name · Your answer needed · Required\. None of your facts/.test(text)), rehearsalFields.join('\n'));
  assert.ok(rehearsalFields.some((text) => /visa sponsorship\? · Your answer needed/.test(text)), rehearsalFields.join('\n'));
  await waitFor(() => evaluate(`(() => { const img = document.getElementById('prefill-shot'); return !img.hidden && img.complete && img.naturalWidth > 0; })()`), 'rehearsal screenshot loaded under the page CSP');

  // Resume editor: save a structured resume, reload, and see it back with a new version.
  await evaluate(`location.assign('/resume')`);
  await waitFor(() => evaluate(`location.pathname === '/resume' && !document.getElementById('resume-form').hidden`), 'resume editor loaded');
  await evaluate(`(() => { document.getElementById('b-name').value='Ada Lovelace'; document.getElementById('b-email').value='ada@example.com'; document.getElementById('add-work').click(); const box=document.querySelector('#work fieldset'); const inputs=box.querySelectorAll('input,textarea'); inputs[0].value='Paystack'; inputs[1].value='Senior Engineer'; inputs[2].value='2022-03'; inputs[4].value='Built payouts\\nCut failures'; document.getElementById('skills').value='Backend: TypeScript, Postgres'; document.getElementById('resume-form').requestSubmit(); })()`);
  await waitFor(async () => /Saved · version 1/.test(await evaluate(`document.getElementById('status').textContent`)) || null, 'resume saved');
  await evaluate(`location.reload()`);
  await waitFor(() => evaluate(`!document.getElementById('resume-form').hidden && document.getElementById('b-name').value === 'Ada Lovelace' && document.querySelectorAll('#work fieldset').length === 1`), 'resume reloaded from the API');
  const savedResume = await evaluate(`fetch('/api/v1/resume').then((r) => r.json()).then((r) => r.data)`);
  assert.equal(savedResume.version, 1);
  assert.deepEqual(savedResume.resume.work[0].highlights, ['Built payouts', 'Cut failures']);
  assert.deepEqual(savedResume.resume.skills[0], { name: 'Backend', keywords: ['TypeScript', 'Postgres'] });
  await evaluate(`location.assign('/account')`);
  await waitFor(() => evaluate(`location.pathname === '/account' && !document.getElementById('billing').hidden`), 'account page loaded');
  assert.match(await evaluate(`document.getElementById('plan').innerText`), /Self-hosted/);
  await evaluate(`location.assign('/dashboard')`);
  await waitFor(() => evaluate(`location.pathname === '/dashboard' && !document.getElementById('glance').hidden`), 'dashboard loaded');
  assert.match(await evaluate(`document.getElementById('summary').innerText`), /Version 1/);
  // The rehearsal run earlier in this script shows up as a recent form fill, linked back to its session.
  assert.equal(await evaluate(`!document.getElementById('fills').hidden && document.querySelectorAll('#fill-table tbody a[href^="/instant-apply/sessions/"]').length > 0`), true);

  // Jobs page: jobs as the collector stores them, browsed, filtered, scored, saved and turned into an application.
  {
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(databasePath);
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
      VALUES ('greenhouse-acme','Acme','https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true','Public API','https://developers.greenhouse.io/job-board.html',?,
      'Open role on Acme''s careers page (Greenhouse)','["boards-api.greenhouse.io"]',1,?,?)`).run(now, now, now);
    const job = db.prepare(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash)
      VALUES (?, 'greenhouse-acme', ?, ?, 'Acme', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    job.run('job-remote', 'r1', 'Senior TypeScript Engineer', 'Remote - EMEA', 'REMOTE', 'Node.js, TypeScript and Postgres.', 'https://example.com/jobs/success',
      'https://job-boards.greenhouse.io/acme/jobs/1', now, now, now, 'h1');
    job.run('job-onsite', 'o1', 'Warehouse Lead', 'Berlin', 'ONSITE', 'Logistics.', 'https://job-boards.greenhouse.io/acme/jobs/2',
      'https://job-boards.greenhouse.io/acme/jobs/2', now, now, now, 'h2');
    db.close();
  }
  await evaluate(`location.assign('/jobs')`);
  await waitFor(() => evaluate(`document.querySelectorAll('#results li').length === 2`), 'jobs listed');
  assert.match(await evaluate(`document.querySelector('#results li .attribution a').textContent`), /Acme's careers page \(Greenhouse\)/, 'each job credits its source');
  assert.equal(await evaluate(`document.querySelector('#results li .attribution a').rel`), 'noopener noreferrer');
  await evaluate(`(() => { document.getElementById('remote').checked = true; document.getElementById('search').requestSubmit(); return true; })()`);
  await waitFor(() => evaluate(`document.querySelectorAll('#results li').length === 1 && /TypeScript/.test(document.querySelector('#results h2').textContent)`), 'remote filter');
  assert.equal(await evaluate('location.search'), '?workMode=REMOTE', 'filters are kept in the address bar');
  await evaluate(`[...document.querySelectorAll('#results li button')].find((b) => b.textContent === 'Check fit').click()`);
  await waitFor(() => evaluate(`/fit · \\d+\\/100/.test(document.querySelector('#results li [role=status]').textContent)`), 'fit shown');
  await evaluate(`[...document.querySelectorAll('#results li button')].find((b) => b.textContent === 'Save').click()`);
  await waitFor(() => evaluate(`[...document.querySelectorAll('#results li button')].some((b) => b.textContent === 'Saved')`), 'job saved');
  await evaluate(`[...document.querySelectorAll('#results li button')].find((b) => b.textContent === 'Prepare application').click()`);
  // Consent is explicit: the first click shows the exact consent statement (policy version 1), the second agrees.
  await waitFor(() => evaluate(`[...document.querySelectorAll('#results li button')].some((b) => b.textContent === 'I agree, prepare')`), 'consent statement shown');
  assert.match(await evaluate(`document.querySelector('#results li .actions .muted').textContent`), /retrieve and extract this public job page for my review/);
  await evaluate(`[...document.querySelectorAll('#results li button')].find((b) => b.textContent === 'I agree, prepare').click()`);
  await waitFor(() => evaluate(`location.pathname.startsWith('/instant-apply/sessions/')`), 'prepare opens an application session', 15_000);

  // Forgot password through the real pages: request → development link → new password → sign in with it.
  await evaluate(`location.assign('/login')`);
  await waitFor(() => evaluate(`location.pathname === '/login' && !!document.querySelector('a[href="/reset-password"]')`), 'forgot-password link');
  await evaluate(`location.assign('/reset-password')`);
  await waitFor(() => evaluate(`!document.getElementById('request').hidden`), 'reset request form');
  await evaluate(`(() => { document.getElementById('email').value = 'browser-e2e@example.test'; document.getElementById('request').requestSubmit(); return true; })()`);
  await waitFor(() => evaluate(`!document.getElementById('dev').hidden`), 'development reset link');
  await evaluate(`document.getElementById('dev-link').click()`);
  await waitFor(() => evaluate(`!document.getElementById('choose').hidden`), 'choose new password');
  await evaluate(`(() => { document.getElementById('password').value = 'a-brand-new-passphrase'; document.getElementById('confirm').value = 'a-brand-new-passphrase'; document.getElementById('choose').requestSubmit(); return true; })()`);
  await waitFor(() => evaluate(`!document.getElementById('done').hidden`), 'password changed');
  const relogin = await evaluate(`fetch('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'browser-e2e@example.test', password: 'a-brand-new-passphrase' }) }).then((r) => r.status)`);
  assert.equal(relogin, 200, 'signs in with the new password');

  process.stdout.write('Instant Apply browser E2E passed: login, consent, analysis/instant launchers, extraction, profile creation/selection, shared facts, evidence confirmation, match, generation opt-in, bounded drafts, approval-gated handoff, prefill rehearsal, resume editor, account page and dashboard; jobs page; sign-up, email verification and password reset pages.\n');
} finally {
  try { socket?.close(); } catch { /* already closed */ }
  for (const child of [browser, api]) {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        delay(2_000),
      ]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }
  rmSync(directory, { recursive: true, force: true });
}

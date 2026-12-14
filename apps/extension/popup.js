// JobPilot side panel: one button, "Apply with JobPilot". One click on a job page:
//   1. first time only: Chrome asks for JobPilot server + supported job-site access, and you sign in to JobPilot;
//   2. sends the job page to JobPilot (the click is your confirmation) and waits until it is read;
//   3. opens the application form when the posting has none (Lever /apply, Ashby /application);
//   4. fills empty fields with your confirmed facts and approved drafts;
//   5. if you switched it on in Settings, AI drafts the open questions that are left, outlined for you to read;
//   6. lists what is still yours to answer.
// "Fill and continue" repeats this page by page, pressing a Next button only when it is the single clear way on and no
// required field is empty, and stops at the last page. The employer's Submit is pressed only when you tap Submit in
// this panel after reviewing; JobPilot checks the page is unchanged first and never presses it twice.
import { MAX_PAGES, applicationFormUrl, decideStep, hasEeoAnswers, hasForm, sameQuestion } from './apply-flow.js';
import { readSettings, saveSetting } from './settings.js';

const $ = (id) => document.getElementById(id);
const apiOriginInput = $('api-origin');
const applyButton = $('apply');
const disconnectButton = $('disconnect');
const aiDrafts = $('ai-drafts');
const connection = $('connection');
const status = $('status');
const results = $('results');
const sessionLink = $('session-link');
const sessionHref = $('session-href');
const continueButton = $('continue');
const stopButton = $('stop');
const reviewBox = $('review');
const reviewText = $('review-text');
const submitButton = $('submit');

// Production/staging origins must be reviewed and added here before distribution.
// This branch intentionally allows only local development origins.
const TRUSTED_API_ORIGINS = new Set([
  'http://127.0.0.1:3000',
  'http://localhost:3000',
]);
const SCOPES = ['instant_apply:intake:create', 'instant_apply:sessions:read', 'instant_apply:fill:read', 'instant_apply:quick_fill'];
// Supported job sites are exactly the HTTPS entries of optional_host_permissions: Chrome can only ask for hosts listed there.
const ATS_ORIGINS = (chrome.runtime.getManifest().optional_host_permissions || []).filter((pattern) => pattern.startsWith('https://'));

// Chrome hides a tab's URL until the user invokes the extension on that tab (activeTab); switching tabs or navigating ends it.
const NO_TAB_ACCESS = 'JobPilot can only read this tab after you click its toolbar icon here. Click the JobPilot icon on this page (twice if the panel closes), then click Apply again.';

// Kept in panel memory so the click handler can start Chrome's prompts synchronously (they need the click's gesture).
const state = { credential: null, hostsGranted: false, pendingAuthorization: null, running: false, stopRequested: false, review: null };

function randomBase64Url(byteLength = 32) {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}
function toBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
}

function getApiOrigin() {
  const parsed = new URL(apiOriginInput.value.trim());
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('Enter only the JobPilot server origin, without a path or credentials.');
  }
  if (!TRUSTED_API_ORIGINS.has(parsed.origin)) {
    throw new Error('This extension build is not configured for that server. Add the reviewed JobPilot origin to TRUSTED_API_ORIGINS before use.');
  }
  return parsed.origin;
}
// Chrome match patterns do not scope permissions by port; the API still validates the exact origin.
const serverPattern = (origin) => `${new URL(origin).protocol}//${new URL(origin).hostname}/*`;
const neededOrigins = (origin) => [serverPattern(origin), ...ATS_ORIGINS];

async function loadCredential() {
  const stored = await chrome.storage.session.get(['accessToken', 'expiresAt', 'scopes', 'apiOrigin']);
  // A token from before one-click apply lacks its scope: treat it as signed out, so the next click reconnects.
  if (!stored.accessToken || !stored.expiresAt || !TRUSTED_API_ORIGINS.has(stored.apiOrigin) || Date.parse(stored.expiresAt) <= Date.now()
    || !SCOPES.every((scope) => stored.scopes?.includes(scope))) {
    await chrome.storage.session.remove(['accessToken', 'expiresAt', 'scopes']);
    return null;
  }
  if (stored.apiOrigin) apiOriginInput.value = stored.apiOrigin;
  return stored;
}

/** Everything the sign-in needs, computed ahead so the click can open Chrome's sign-in window straight away. */
async function prepareAuthorization() {
  state.pendingAuthorization = null;
  const apiOrigin = getApiOrigin();
  const verifier = randomBase64Url(32);
  const challenge = await pkceChallenge(verifier);
  const nonce = randomBase64Url(24);
  const authState = randomBase64Url(24);
  const extensionId = chrome.runtime.id;
  const redirectUri = chrome.identity.getRedirectURL();
  const authorizationUrl = new URL('/extension/authorize', apiOrigin);
  authorizationUrl.searchParams.set('client_id', extensionId);
  authorizationUrl.searchParams.set('redirect_uri', redirectUri);
  authorizationUrl.searchParams.set('state', authState);
  authorizationUrl.searchParams.set('code_challenge', challenge);
  authorizationUrl.searchParams.set('nonce', nonce);
  authorizationUrl.searchParams.set('scope', SCOPES.join(' '));
  // Keep the verifier only in panel memory until the one-time exchange completes.
  state.pendingAuthorization = { apiOrigin, verifier, nonce, state: authState, extensionId, redirectUri, authorizationUrl: authorizationUrl.toString() };
}

async function exchangeCode(auth, callbackUrl) {
  if (!callbackUrl) throw new Error('Sign-in was cancelled.');
  const callback = new URL(callbackUrl);
  if (callback.searchParams.get('state') !== auth.state) throw new Error('Authorization state did not match.');
  const code = callback.searchParams.get('code');
  if (!code) throw new Error('JobPilot did not return an authorization code.');
  const response = await fetch(`${auth.apiOrigin}/api/v1/extension/auth/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, codeVerifier: auth.verifier, extensionId: auth.extensionId, redirectUri: auth.redirectUri, nonce: auth.nonce }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message || 'Could not connect to JobPilot.');
  await chrome.storage.session.set({ accessToken: result.data.accessToken, expiresAt: result.data.expiresAt, scopes: result.data.scopes, apiOrigin: auth.apiOrigin });
  return loadCredential();
}

async function api(credential, path, options = {}) {
  const response = await fetch(`${credential.apiOrigin}${path}`, {
    method: options.method ?? 'GET',
    headers: { authorization: `Bearer ${credential.accessToken}`, ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers ?? {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const result = await response.json().catch(() => ({}));
  if (response.status === 401) { await chrome.storage.session.remove(['accessToken', 'expiresAt', 'scopes']); state.credential = null; }
  return { ok: response.ok, status: response.status, data: result.data, error: result.error };
}

// ---- Page ------------------------------------------------------------------------------------------------------

async function captureVisibleJobPage() {
  const main = document.querySelector('main') || document.querySelector('article') || document.body;
  const meta = (selector) => document.querySelector(selector)?.getAttribute('content')?.trim() || null;
  // Send only JobPosting nodes (employer @id resolved): whole @graph blocks routinely exceed the server's 8,000-char bound.
  const isPosting = (node) => [].concat(node?.['@type']).some((type) => String(type).toLowerCase() === 'jobposting');
  const structuredData = [];
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    let root;
    try { root = JSON.parse(script.textContent || ''); } catch { continue; }
    const nodes = [].concat(root, ...[].concat(root).map((item) => item?.['@graph'] || []));
    for (const node of nodes.filter(isPosting)) {
      const org = node.hiringOrganization;
      const resolved = org?.['@id'] && !org.name ? nodes.find((item) => item?.['@id'] === org['@id']) : null;
      const value = JSON.stringify(resolved ? { ...node, hiringOrganization: resolved } : node);
      if (value.length <= 8000 && structuredData.length < 2) structuredData.push(value);
    }
  }
  return {
    title: (document.title || '').slice(0, 300),
    description: (meta('meta[name="description"]') || '').slice(0, 1000) || null,
    siteName: (meta('meta[property="og:site_name"]') || '').slice(0, 200) || null,
    visibleText: (main?.innerText || '').slice(0, 8000),
    structuredData,
  };
}

/** The tab's URL without credential-like query parameters or a fragment, as JobPilot stores it. */
function cleanPageUrl(url) {
  const pageUrl = new URL(url);
  if (pageUrl.protocol !== 'https:' || pageUrl.username || pageUrl.password) throw new Error('Open the job on an HTTPS page first.');
  for (const key of [...pageUrl.searchParams.keys()]) {
    if (/(token|auth|code|secret|session|password|signature|credential|jwt|nonce|state)/i.test(key)) pageUrl.searchParams.delete(key);
  }
  pageUrl.hash = '';
  return pageUrl;
}

/** Runs fill-form.js and one of its functions in the page and every frame Chrome lets us reach. */
async function inPage(tabId, func, args = []) {
  const run = async (target) => {
    await chrome.scripting.executeScript({ target, files: ['fill-form.js'] });
    return chrome.scripting.executeScript({ target, func, args });
  };
  // If Chrome refuses the whole call over one inaccessible frame, still run in the page itself.
  const injections = await run({ tabId, allFrames: true }).catch(() => run({ tabId }));
  return injections.filter((injection) => injection.result).map((injection) => ({ frameId: injection.frameId, ...injection.result }));
}


function waitForTabComplete(tabId, timeoutMs = 15_000) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(listener); resolve(); };
    const listener = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const timer = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
  });
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Same job if JobPilot already has this page, or it is a later page of the job we sent last (/apply, a Workday step). */
async function knownSession(pageUrl) {
  const { jobs = {}, lastJob } = await chrome.storage.session.get(['jobs', 'lastJob']);
  const key = pageUrl.origin + pageUrl.pathname.replace(/\/$/, '');
  if (jobs[key]) return jobs[key];
  if (lastJob && lastJob.origin === pageUrl.origin && (pageUrl.pathname.startsWith(lastJob.path) || /myworkday(jobs|site)\.com$/i.test(pageUrl.hostname))) return lastJob.id;
  return null;
}
async function rememberSession(pageUrl, id) {
  const { jobs = {} } = await chrome.storage.session.get('jobs');
  const key = pageUrl.origin + pageUrl.pathname.replace(/\/$/, '');
  const recent = Object.entries({ ...jobs, [key]: id }).slice(-30);
  await chrome.storage.session.set({ jobs: Object.fromEntries(recent), lastJob: { id, origin: pageUrl.origin, path: pageUrl.pathname.replace(/\/$/, '') }, lastSessionId: id });
}

async function sendJob(credential, tab, pageUrl) {
  say('Reading this job page…');
  const [capture] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: captureVisibleJobPage });
  const snapshot = capture?.result;
  if (!snapshot?.visibleText) throw new Error('No visible page text was available to read.');
  say('Sending the job to JobPilot…');
  const sent = await api(credential, '/api/v1/instant-apply/intakes', {
    method: 'POST', headers: { 'idempotency-key': crypto.randomUUID() },
    body: { sourceUrl: pageUrl.toString(), consent: { processJobPage: true, policyVersion: '1' }, snapshot },
  });
  if (!sent.ok) throw new Error(sent.error?.message || 'JobPilot could not accept this page.');
  const id = sent.data.sessionId;
  await rememberSession(pageUrl, id);
  say('JobPilot is reading the job…');
  for (let attempt = 0; attempt < 30; attempt++) {
    const read = await api(credential, `/api/v1/instant-apply/sessions/${encodeURIComponent(id)}`);
    if (!read.ok) throw new Error(read.error?.message || 'Could not read the job in JobPilot.');
    if (read.data.status === 'EXTRACTED') return id;
    if (read.data.status === 'FAILED' || read.data.status === 'CANCELLED') throw new Error(read.data.errorMessage || 'JobPilot could not read a job on this page. Open the job posting and click Apply again.');
    await pause(1000);
  }
  throw new Error('JobPilot is still reading this job. Click Apply again in a moment.');
}

// ---- One click ---------------------------------------------------------------------------------------------------

function say(text) { status.textContent = text; }
function row(text, className = '') {
  const item = document.createElement('li');
  item.textContent = text;
  if (className) item.className = className;
  results.append(item);
  return item;
}

const SKIPPED = {
  SIGN_IN: 'This is a sign-in or create-account page. JobPilot never fills logins: sign in yourself, then click Apply on the application form.',
  EQUAL_OPPORTUNITY: 'This step asks equal-opportunity questions (gender, ethnicity, disability, veteran status). JobPilot fills it only from answers you saved in JobPilot with sensitive answers switched on; you have none, so this step is yours.',
};
const DRAFT_SKIPS = {
  DISABLED: 'AI drafting is turned off on this JobPilot server (JOBPILOT_PREFILL_AI_DRAFTS).',
  GENERATION_DISABLED: 'Turn on document generation in JobPilot settings to let AI draft open questions.',
  BUDGET_EXHAUSTED: 'This job has used its AI draft limit.',
  PLAN_LIMIT: 'Your plan has no AI drafts left this period.',
  RATE_LIMITED: 'Too many drafts in a minute; click Apply again shortly.',
  NOTHING_TO_DRAFT: 'Your confirmed facts did not support an answer to the open questions, so they are left for you.',
};

/** Everything before filling: the job in JobPilot, the form open, your details for it. Null when this page is not fillable. */
async function prepare(credential) {
  results.replaceChildren();
  sessionLink.hidden = true;
  let [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('Open a job page first.');
  if (!tab.url) throw new Error(NO_TAB_ACCESS);
  let pageUrl = cleanPageUrl(tab.url);

  let probe = await inPage(tab.id, () => jobpilotProbe());
  const guard = probe.map((frame) => frame.guard).find(Boolean);
  if (guard === 'SIGN_IN') { say(SKIPPED.SIGN_IN); return null; }

  let sessionId = await knownSession(pageUrl) ?? await sendJob(credential, tab, pageUrl);
  sessionHref.href = `${credential.apiOrigin}/instant-apply/sessions/${encodeURIComponent(sessionId)}`;
  sessionLink.hidden = false;

  // The posting has no form: open the employer's application page in this tab (a navigation, not a click on their site).
  const formUrl = hasForm(probe) || guard ? null : applicationFormUrl(pageUrl.toString());
  if (formUrl) {
    say('Opening the application form…');
    await chrome.tabs.update(tab.id, { url: formUrl });
    await waitForTabComplete(tab.id);
    for (let attempt = 0; attempt < 4 && !hasForm(probe); attempt++) {
      await pause(attempt ? 1000 : 400); // forms render after load on these sites
      probe = await inPage(tab.id, () => jobpilotProbe()).catch(() => []);
    }
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    pageUrl = cleanPageUrl(tab.url || formUrl);
    await rememberSession(pageUrl, sessionId);
  }

  say('Getting your confirmed details…');
  let prepared = await api(credential, `/api/v1/instant-apply/sessions/${encodeURIComponent(sessionId)}/quick-fill`, { method: 'POST', body: {} });
  if (prepared.status === 404) {
    // JobPilot no longer has the job we remembered (deleted or another account): send this page again.
    await chrome.storage.session.remove(['jobs', 'lastJob']);
    sessionId = await sendJob(credential, tab, pageUrl);
    sessionHref.href = `${credential.apiOrigin}/instant-apply/sessions/${encodeURIComponent(sessionId)}`;
    prepared = await api(credential, `/api/v1/instant-apply/sessions/${encodeURIComponent(sessionId)}/quick-fill`, { method: 'POST', body: {} });
  }
  if (!prepared.ok) throw new Error(prepared.error?.message || 'Could not load your details for this job.');
  if (prepared.data.profileAutoSelected) row('Used your candidate profile for this job.');
  // Gender, ethnicity, veteran and disability answers are used only with your sensitive-answers setting on (the server
  // says so); without it, a profile detail with one of those names is never typed into the form.
  const options = { eeo: prepared.data.sensitiveAnswers === true };
  const fields = options.eeo ? prepared.data.fields : prepared.data.fields.filter((field) => !hasEeoAnswers([field]));
  if (guard === 'EQUAL_OPPORTUNITY' && !(options.eeo && hasEeoAnswers(fields))) { say(SKIPPED.EQUAL_OPPORTUNITY); return null; }
  return { tab, sessionId, fields, options };
}

/** Fills the page now open with your details, your saved choices and (if switched on) AI drafts. Reports each one. */
async function fillPage(credential, { tab, sessionId, fields, options }) {
  say('Filling this page with your confirmed details…');
  const frames = await inPage(tab.id, (list, opts) => jobpilotFill(list, opts), [fields, options]);
  // Dropdowns, radio buttons and yes/no buttons: chosen from your own answers, never guessed.
  const choices = await inPage(tab.id, (list, opts) => jobpilotChoose(list, opts).then((chosen) => ({ chosen, needsYou: jobpilotCustomControlsLeft() })), [fields, options]);
  const filled = [...frames.flatMap((frame) => frame.filled), ...choices.flatMap((frame) => frame.chosen)];

  // Open questions still empty: drafted only when you switched it on, never for sensitive questions.
  let drafted = 0;
  const draftedLabels = new Set();
  const open = frames.flatMap((frame) => frame.left.filter((item) => item.open).map((item) => ({ ...item, frameId: frame.frameId }))).slice(0, 10);
  if (aiDrafts.checked && open.length) {
    say(`Drafting ${open.length} open question(s) from your confirmed facts…`);
    const drafts = await api(credential, `/api/v1/instant-apply/sessions/${encodeURIComponent(sessionId)}/quick-fill`, {
      method: 'POST', body: { draftOpenQuestions: true, questions: open.map((item) => item.label) },
    });
    if (drafts.ok && drafts.data.drafts.length) {
      for (const frameId of new Set(open.map((item) => item.frameId))) {
        const mine = open.filter((item) => item.frameId === frameId).flatMap((item) => {
          const draft = drafts.data.drafts.find((candidate) => sameQuestion(candidate.question, item.label));
          if (!draft) return [];
          draftedLabels.add(item.label);
          return [{ i: item.i, value: draft.answer }];
        });
        if (!mine.length) continue;
        const [done] = await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, func: (list) => jobpilotFillDrafts(list), args: [mine] });
        drafted += done?.result || 0;
      }
    } else if (drafts.ok && drafts.data.draftsSkipped) row(DRAFT_SKIPS[drafts.data.draftsSkipped] || 'No AI drafts this time.', 'you');
    else if (!drafts.ok) row(drafts.error?.message || 'AI drafts are unavailable right now.', 'you');
  }

  for (const item of filled) row(`✓ ${item.label} ← ${item.key}`);
  if (drafted) row(`${drafted} AI draft(s), outlined in orange on the form: read and edit each one.`, 'draft');
  const yours = frames.flatMap((frame) => frame.left).filter((item) => item.required && !draftedLabels.has(item.label));
  for (const item of yours.slice(0, 12)) row(`Your answer: ${item.label.slice(0, 120)}`, 'you');
  const needsYou = frames.some((frame) => frame.workday) ? choices.reduce((total, frame) => total + (frame.needsYou || 0), 0) : 0;
  if (needsYou) row(`${needsYou} dropdown(s) or date(s) on this Workday step are yours to pick.`, 'you');

  // Forms from another site that Chrome would not let us reach: offer to open them in their own tab.
  const reached = new Set(frames.map((frame) => frame.origin));
  for (const src of [...new Set(frames.flatMap((frame) => frame.embeddedForms))].filter((src) => !reached.has(new URL(src).origin))) {
    const item = row('');
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'secondary';
    button.textContent = `Open the embedded form from ${new URL(src).hostname} in its own tab`;
    button.addEventListener('click', () => chrome.tabs.create({ url: src }));
    item.append(button);
  }
  return { filled: filled.length, drafted, left: frames.some((frame) => frame.left.length), embedded: frames.some((frame) => frame.embeddedForms.length), workday: frames.some((frame) => frame.workday) };
}

async function applyOnce(credential) {
  const context = await prepare(credential);
  if (!context) return;
  const page = await fillPage(credential, context);
  const workday = page.workday ? ' On Workday, click Fill and continue to move through the steps, or press Save and Continue yourself.' : '';
  if (!page.filled && !page.drafted && !page.embedded && !page.left) {
    say('Job saved to JobPilot. This page has no form: open the application form, then click Apply again.');
    return;
  }
  say((page.filled || page.drafted
    ? `Filled ${page.filled} field(s)${page.drafted ? ` and drafted ${page.drafted}` : ''}. Check every field, then submit it yourself.`
    : 'Nothing on this page matched your confirmed details.') + workday);
}

// ---- Fill and continue -------------------------------------------------------------------------------------------

const STOPS = {
  SIGN_IN: SKIPPED.SIGN_IN,
  EQUAL_OPPORTUNITY: SKIPPED.EQUAL_OPPORTUNITY,
  CHALLENGE: 'The site shows a human check. Complete it yourself, then click Fill and continue again.',
  REQUIRED: 'Stopped: a required field needs your answer. Fill it in, then click Fill and continue again.',
  DRAFTS: 'Stopped: AI drafted answers on this page. Read and edit each one, then click Fill and continue again.',
  NO_BUTTON: 'Stopped: no Next or Submit button was found on this page.',
  SEVERAL_FORMS: 'Stopped: this page has more than one form. Continue yourself.',
  NEXT_UNCLEAR: 'Stopped: there is more than one way forward on this page. Press the right button yourself.',
  SUBMIT_UNCLEAR: 'Stopped at the last page: its Submit button is not clear. Check the page and submit it yourself.',
  TOO_MANY_PAGES: `Stopped after ${MAX_PAGES} pages. Click Fill and continue again to keep going.`,
  UNCHANGED: 'Stopped: the page did not move on after Next. Look for an error message on the form.',
  STOPPED: 'Stopped, as you asked.',
};

async function stepsNow(tabId, fields, options) {
  const frames = await inPage(tabId, (list, opts) => jobpilotSteps(list, opts), [fields, options]).catch(() => []);
  return frames;
}

/** Waits for the page to move on after Next (new address, headings or fields), through reloads. */
async function waitForNewPage(tabId, fields, options, before) {
  for (let waited = 0; waited < 15_000; waited += 400) {
    await pause(400);
    if (state.stopRequested) return false;
    const frames = await stepsNow(tabId, fields, options);
    if (frames.length && !frames.some((frame) => frame.signature === before.get(frame.frameId))) {
      await pause(600); // let the new step finish drawing its fields
      return true;
    }
  }
  return false;
}

async function continueFlow(credential) {
  hideReview();
  const context = await prepare(credential);
  if (!context) return;
  let moved = 0;
  while (true) {
    if (state.stopRequested) { say(STOPS.STOPPED); return; }
    const page = await fillPage(credential, context);
    if (state.stopRequested) { say(STOPS.STOPPED); return; }
    const frames = await stepsNow(context.tab.id, context.fields, context.options);
    const decision = decideStep(frames, moved, page.drafted);
    if (decision.action === 'stop') {
      for (const label of decision.left || []) row(`Your answer: ${label}`, 'you');
      say(STOPS[decision.reason] || 'Stopped. Continue yourself.');
      return;
    }
    if (decision.action === 'review') { showReview(context, decision, frames); return; }
    say(`Page ${moved + 1} filled. Pressing “${decision.label}”…`);
    const before = new Map(frames.map((frame) => [frame.frameId, frame.signature]));
    const [pressed] = await chrome.scripting.executeScript({ target: { tabId: context.tab.id, frameIds: [decision.frameId ?? 0] },
      func: (label) => jobpilotPress('next', label), args: [decision.label] });
    if (!pressed?.result) { say(STOPS.NEXT_UNCLEAR); return; }
    moved++;
    if (!await waitForNewPage(context.tab.id, context.fields, context.options, before)) { say(state.stopRequested ? STOPS.STOPPED : STOPS.UNCHANGED); return; }
    row(`→ Page ${moved + 1}`);
  }
}

// ---- Review and Submit (your tap) --------------------------------------------------------------------------------

function hideReview() { state.review = null; reviewBox.hidden = true; }
function showReview(context, decision, frames) {
  const host = new URL(decision.url || context.tab.url).hostname;
  state.review = { tabId: context.tab.id, frameId: decision.frameId ?? 0, url: decision.url, label: decision.label, fields: context.fields, options: context.options,
    textBefore: frames.map((frame) => frame.text || '').join('\n') };
  reviewText.textContent = `Last page reached. Check every page of the form above in the tab. Submit sends this application to ${host} now; it cannot be taken back.`;
  submitButton.textContent = `Submit (presses “${decision.label}”)`;
  reviewBox.hidden = false;
  say('Ready for your review.');
}

async function submitReviewed() {
  const review = state.review;
  if (!review) return;
  hideReview();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id !== review.tabId) { say('Open the tab you reviewed, then click Fill and continue again.'); return; }
  // The page must still be the one you reviewed: same address, same single Submit button, nothing required empty.
  const frames = await stepsNow(review.tabId, review.fields, review.options);
  const now = decideStep(frames, 0, 0);
  if (now.action !== 'review' || now.label !== review.label || now.url !== review.url) {
    say('The page changed since your review, so nothing was sent. Click Fill and continue again.');
    return;
  }
  const [pressed] = await chrome.scripting.executeScript({ target: { tabId: review.tabId, frameIds: [review.frameId] },
    func: (label) => jobpilotPress('submit', label), args: [review.label] });
  if (!pressed?.result) { say('The Submit button changed, so nothing was sent. Check the page and submit it yourself.'); return; }
  say('Submit pressed. Waiting for the employer’s confirmation…');
  for (let waited = 0; waited < 15_000; waited += 500) {
    await pause(500);
    const seen = await inPage(review.tabId, (before) => ({ confirmed: jobpilotConfirmation(before) }), [review.textBefore]).catch(() => []);
    if (seen.some((frame) => frame.confirmed)) { say('Sent: the page confirms your application.'); row('✓ Application submitted', ''); return; }
  }
  // Never pressed twice: a second press could send a duplicate.
  say('Submit was pressed, but no confirmation appeared. Check the page (and your email) before doing anything else; do not submit again.');
}

function setConnected(credential) {
  state.credential = credential;
  connection.textContent = credential ? 'Connected for this browser session' : 'Not connected';
  disconnectButton.hidden = !credential;
}

// Chrome shows its permission prompt and sign-in window only during the click, so both start before anything awaits.
applyButton.addEventListener('click', () => start(applyOnce));
continueButton.addEventListener('click', () => start(continueFlow));
stopButton.addEventListener('click', () => { state.stopRequested = true; say('Stopping after this step…'); });
submitButton.addEventListener('click', () => {
  if (state.running || !state.review) return;
  state.running = true;
  setBusy(true);
  void submitReviewed().catch((error) => say(error instanceof Error ? error.message : 'Could not submit.')).finally(() => { state.running = false; setBusy(false); });
});
// Switching tab stops a running Fill and continue.
chrome.tabs.onActivated.addListener(() => { if (state.running) state.stopRequested = true; hideReview(); });

function setBusy(busy) {
  applyButton.disabled = busy;
  continueButton.disabled = busy;
  stopButton.hidden = !busy;
}

function start(flow) {
  if (state.running) return;
  hideReview();
  let origin;
  try { origin = getApiOrigin(); } catch (error) { say(error.message); return; }
  const auth = !state.credential ? state.pendingAuthorization : null;
  if (!state.credential && (!auth || auth.apiOrigin !== origin)) { say('Getting ready… click Apply again.'); void prepareAuthorization().catch((error) => say(error.message)); return; }
  const hosts = state.hostsGranted ? Promise.resolve(true) : chrome.permissions.request({ origins: neededOrigins(origin) });
  const signIn = auth ? chrome.identity.launchWebAuthFlow({ url: auth.authorizationUrl, interactive: true }) : null;
  // Handled below after the permission answer; this stops an early sign-in failure from surfacing as unhandled.
  signIn?.catch(() => undefined);
  state.running = true;
  state.stopRequested = false;
  setBusy(true);
  void (async () => {
    try {
      if (!await hosts) throw new Error('JobPilot needs access to your JobPilot server and the supported job sites to apply.');
      state.hostsGranted = true;
      let credential = state.credential;
      if (signIn) {
        say('Waiting for you to sign in to JobPilot…');
        credential = await exchangeCode(auth, await signIn);
        state.pendingAuthorization = null;
        setConnected(credential);
      }
      await flow(credential);
    } catch (error) {
      say(error instanceof Error ? error.message : 'Could not apply on this page.');
    } finally {
      if (!state.credential && !state.pendingAuthorization) void prepareAuthorization().catch(() => undefined);
      state.running = false;
      setBusy(false);
    }
  })();
}

aiDrafts.addEventListener('change', () => { void saveSetting('aiDrafts', aiDrafts.checked); });
apiOriginInput.addEventListener('change', () => {
  void chrome.permissions.contains({ origins: neededOrigins(getApiOrigin()) }).then((granted) => { state.hostsGranted = granted; }).catch(() => undefined);
  if (!state.credential) void prepareAuthorization().catch((error) => say(error.message));
});

disconnectButton.addEventListener('click', async () => {
  disconnectButton.disabled = true;
  try {
    const credential = await loadCredential();
    if (credential) await fetch(`${credential.apiOrigin}/api/v1/extension/auth/revoke`, { method: 'POST', headers: { authorization: `Bearer ${credential.accessToken}` } });
    await chrome.storage.session.remove(['accessToken', 'expiresAt', 'scopes', 'apiOrigin', 'lastSessionId', 'jobs', 'lastJob']);
    setConnected(null);
    results.replaceChildren();
    sessionLink.hidden = true;
    say('Disconnected.');
    await prepareAuthorization();
  } catch {
    say('Could not revoke the extension token. Remove the extension session from JobPilot and retry.');
  } finally { disconnectButton.disabled = false; }
});

void (async () => {
  const [credential, settings] = await Promise.all([loadCredential().catch(() => null), readSettings()]);
  setConnected(credential);
  aiDrafts.checked = settings.aiDrafts;
  try { state.hostsGranted = await chrome.permissions.contains({ origins: neededOrigins(getApiOrigin()) }); } catch { state.hostsGranted = false; }
  if (!credential) await prepareAuthorization().catch((error) => say(error.message));
})();

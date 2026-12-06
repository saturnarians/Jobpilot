const $ = (id) => document.getElementById(id);
const apiOriginInput = $('api-origin');
const connectButton = $('connect');
const disconnectButton = $('disconnect');
const captureButton = $('capture');
const review = $('review');
const preview = $('preview');
const consent = $('consent');
const sendButton = $('send');
const connection = $('connection');
const status = $('status');
const fillSection = $('fill-section');
const fillButton = $('fill');
const filledList = $('filled');

// Production/staging origins must be reviewed and added here before distribution.
// This branch intentionally allows only local development origins.
const TRUSTED_API_ORIGINS = new Set([
  'http://127.0.0.1:3000',
  'http://localhost:3000',
]);

let captured = null;
let activeTabUrl = null;
let idempotencyKey = null;
let pendingAuthorization = null;

function randomBase64Url(byteLength = 32) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return toBase64Url(bytes);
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

// Chrome hides a tab's URL until the user invokes the extension on that tab (activeTab); switching tabs or navigating ends it.
const NO_TAB_ACCESS = 'JobPilot can only read this tab after you click its toolbar icon here. Click the JobPilot icon on this page (twice if the panel closes), then try again.';

function getApiOrigin() {
  const value = apiOriginInput.value.trim();
  const parsed = new URL(value);
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('Enter only the JobPilot server origin, without a path or credentials.');
  }
  if (!TRUSTED_API_ORIGINS.has(parsed.origin)) {
    throw new Error('This extension build is not configured for that server. Add the reviewed JobPilot origin to TRUSTED_API_ORIGINS before use.');
  }
  return parsed.origin;
}

async function grantHostPermission(origin) {
  const parsed = new URL(origin);
  // Chrome match patterns do not scope permissions by port; the API still validates the exact origin.
  const hostPattern = `${parsed.protocol}//${parsed.hostname}/*`;
  const granted = await chrome.permissions.request({ origins: [hostPattern] });
  if (!granted) throw new Error('JobPilot server permission was not granted.');
}

async function loadCredential() {
  const stored = await chrome.storage.session.get(['accessToken', 'expiresAt', 'scopes', 'apiOrigin']);
  if (!stored.accessToken || !stored.expiresAt || !TRUSTED_API_ORIGINS.has(stored.apiOrigin) || Date.parse(stored.expiresAt) <= Date.now()) {
    await chrome.storage.session.remove(['accessToken', 'expiresAt', 'scopes']);
    return null;
  }
  if (stored.apiOrigin) apiOriginInput.value = stored.apiOrigin;
  return stored;
}

async function prepareAuthorization() {
  status.textContent = 'Requesting permission for the JobPilot server…';
  const apiOrigin = getApiOrigin();
  await grantHostPermission(apiOrigin);

  const verifier = randomBase64Url(32);
  const challenge = await pkceChallenge(verifier);
  const nonce = randomBase64Url(24);
  const state = randomBase64Url(24);
  const extensionId = chrome.runtime.id;
  const redirectUri = chrome.identity.getRedirectURL();
  const scopes = ['instant_apply:intake:create', 'instant_apply:sessions:read', 'instant_apply:fill:read'];
  const authorizationUrl = new URL('/extension/authorize', apiOrigin);
  authorizationUrl.searchParams.set('client_id', extensionId);
  authorizationUrl.searchParams.set('redirect_uri', redirectUri);
  authorizationUrl.searchParams.set('state', state);
  authorizationUrl.searchParams.set('code_challenge', challenge);
  authorizationUrl.searchParams.set('nonce', nonce);
  authorizationUrl.searchParams.set('scope', scopes.join(' '));

  // Keep the verifier only in popup memory until the one-time exchange completes.
  pendingAuthorization = { apiOrigin, verifier, nonce, state, extensionId, redirectUri, authorizationUrl: authorizationUrl.toString() };
  connectButton.textContent = 'Continue to JobPilot';
  status.textContent = 'Server permission granted. Click Continue to sign in and approve the extension.';
}

async function completeAuthorization() {
  if (!pendingAuthorization) throw new Error('Start the connection flow again.');
  if (getApiOrigin() !== pendingAuthorization.apiOrigin) {
    pendingAuthorization = null;
    await prepareAuthorization();
    return;
  }
  const auth = pendingAuthorization;
  status.textContent = 'Waiting for you to authorize JobPilot in the browser…';
  // Invoke the interactive Chrome flow directly from this click before awaiting other work.
  const flow = chrome.identity.launchWebAuthFlow({ url: auth.authorizationUrl, interactive: true });
  const callbackUrl = await flow;
  if (!callbackUrl) throw new Error('Authorization was cancelled.');
  const callback = new URL(callbackUrl);
  if (callback.searchParams.get('state') !== auth.state) throw new Error('Authorization state did not match.');
  const code = callback.searchParams.get('code');
  if (!code) throw new Error('JobPilot did not return an authorization code.');

  status.textContent = 'Exchanging the one-time code…';
  const response = await fetch(`${auth.apiOrigin}/api/v1/extension/auth/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code, codeVerifier: auth.verifier, extensionId: auth.extensionId,
      redirectUri: auth.redirectUri, nonce: auth.nonce,
    }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message || 'Could not connect to JobPilot.');

  await chrome.storage.session.set({
    accessToken: result.data.accessToken,
    expiresAt: result.data.expiresAt,
    scopes: result.data.scopes,
    apiOrigin: auth.apiOrigin,
  });
  pendingAuthorization = null;
  connectButton.textContent = 'Connect account';
  connection.textContent = 'Connected for this browser session';
  status.textContent = 'Connected. Your extension token is stored for this browser session only.';
  captureButton.disabled = false;
  disconnectButton.hidden = false;
  fillSection.hidden = false;
}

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

async function capture() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('No active page is available to capture.');
  if (!tab.url) throw new Error(NO_TAB_ACCESS);
  const pageUrl = new URL(tab.url);
  if (pageUrl.protocol !== 'https:' || pageUrl.username || pageUrl.password) {
    throw new Error('Only HTTPS job pages without embedded credentials can be captured.');
  }
  // Drop common credential-like query parameters and fragments before persisting the source URL.
  for (const key of [...pageUrl.searchParams.keys()]) {
    if (/(token|auth|code|secret|session|password|signature|credential|jwt|nonce|state)/i.test(key)) {
      pageUrl.searchParams.delete(key);
    }
  }
  pageUrl.hash = '';
  const [result] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: captureVisibleJobPage,
  });
  if (!result?.result?.visibleText) throw new Error('No visible page text was available to capture.');
  captured = result.result;
  activeTabUrl = pageUrl.toString();
  idempotencyKey = crypto.randomUUID();
  preview.textContent = JSON.stringify(captured, null, 2);
  review.hidden = false;
  consent.checked = false;
  consent.disabled = false;
  sendButton.disabled = true;
  status.textContent = 'Review the captured fields and confirm before sending.';
}

async function waitForSession(apiOrigin, token, sessionId) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await fetch(`${apiOrigin}/api/v1/instant-apply/sessions/${encodeURIComponent(sessionId)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message || 'Could not read the intake session.');
    if (['EXTRACTED', 'FAILED', 'CANCELLED'].includes(result.data.status)) return result.data;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return null;
}

async function sendSnapshot() {
  if (!captured || !activeTabUrl || !consent.checked) throw new Error('Review the capture and confirm consent first.');
  const credential = await loadCredential();
  if (!credential) throw new Error('Your JobPilot connection has expired. Connect again.');
  const response = await fetch(`${credential.apiOrigin}/api/v1/instant-apply/intakes`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${credential.accessToken}`,
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey || (idempotencyKey = crypto.randomUUID()),
    },
    body: JSON.stringify({
      sourceUrl: activeTabUrl,
      consent: { processJobPage: true, policyVersion: '1' },
      snapshot: captured,
    }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message || 'JobPilot could not accept this page.');
  await chrome.storage.session.set({ lastSessionId: result.data.sessionId });
  // Keep the same idempotency key if the request is retried after a network failure.
  sendButton.disabled = true;
  consent.disabled = true;
  status.textContent = 'Job accepted. Checking extraction status…';
  const session = await waitForSession(credential.apiOrigin, credential.accessToken, result.data.sessionId);
  if (session?.status === 'EXTRACTED') {
    status.textContent = 'Job extracted. Opening your JobPilot review page…';
  } else if (session?.status === 'FAILED') {
    status.textContent = session.errorMessage || 'JobPilot could not extract this page.';
    return;
  } else {
    status.textContent = 'Job accepted and still processing. Opening your session…';
  }
  await chrome.tabs.create({ url: `${credential.apiOrigin}/instant-apply/sessions/${encodeURIComponent(result.data.sessionId)}` });
}

async function fillActiveForm() {
  const credential = await loadCredential();
  if (!credential) throw new Error('Your JobPilot connection has expired. Connect again.');
  if (!credential.scopes?.includes('instant_apply:fill:read')) throw new Error('Disconnect and connect again to allow form filling.');
  const { lastSessionId } = await chrome.storage.session.get('lastSessionId');
  if (!lastSessionId) throw new Error('Send a job to JobPilot first, then approve its drafts before filling a form.');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('Open the employer application form first.');
  if (!tab.url) throw new Error(NO_TAB_ACCESS);
  if (new URL(tab.url).protocol !== 'https:') throw new Error('Open the employer application form on an HTTPS page first.');
  const response = await fetch(`${credential.apiOrigin}/api/v1/instant-apply/sessions/${encodeURIComponent(lastSessionId)}/fill-data`, {
    headers: { authorization: `Bearer ${credential.accessToken}` },
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message || 'Could not load your details for this job.');
  if (!result.data.fields.length) throw new Error('Nothing to fill yet. Confirm your profile facts and approve a draft for this job in JobPilot.');
  // allFrames reaches the top page (activeTab) plus any ATS frame the user already allowed; Chrome skips frames it may not access.
  const inject = async (target) => {
    await chrome.scripting.executeScript({ target, files: ['fill-form.js'] });
    return chrome.scripting.executeScript({ target, func: (fields) => jobpilotFill(fields), args: [result.data.fields] });
  };
  // If Chrome refuses the whole call over one inaccessible frame, still fill the page itself.
  const injections = await inject({ tabId: tab.id, allFrames: true }).catch(() => inject({ tabId: tab.id }));
  const frames = injections.map((injection) => injection.result).filter(Boolean);
  const filled = frames.flatMap((frame) => frame.filled);
  const reached = new Set(frames.map((frame) => frame.origin));
  const embeddedForms = [...new Set(frames.flatMap((frame) => frame.embeddedForms))].filter((src) => !reached.has(new URL(src).origin));
  filledList.replaceChildren(...filled.map((item) => {
    const row = document.createElement('li');
    row.textContent = `${item.label} ← ${item.key}`;
    return row;
  }));
  for (const src of embeddedForms) filledList.append(embeddedFormRow(src));
  const embeddedNote = embeddedForms.length ? ' This page also embeds a form from another site: allow JobPilot there, or open it in its own tab and click Fill again.' : '';
  const skipped = frames.map((frame) => frame.skipped).find(Boolean);
  const workday = frames.some((frame) => frame.workday);
  const needsYou = frames.reduce((total, frame) => total + (frame.needsYou || 0), 0);
  if (skipped && !filled.length) {
    status.textContent = SKIPPED[skipped] || 'JobPilot does not fill this page.';
    if (workday) await offerWorkdayAccess();
    return;
  }
  // Workday is a multi-step form: Fill works one step at a time and never presses Save and Continue.
  const workdayNote = workday ? ` Workday: fill each step this way, then press Save and Continue yourself.${needsYou ? ` ${needsYou} dropdown(s) or date(s) on this step are yours to pick.` : ''}` : '';
  status.textContent = (filled.length
    ? `Filled ${filled.length} field(s). Check every field on the page, then submit it yourself.`
    : 'No empty fields on this page matched your confirmed facts or approved drafts.') + embeddedNote + workdayNote;
  if (workday) await offerWorkdayAccess();
}

const SKIPPED = {
  SIGN_IN: 'This is a sign-in or create-account page. JobPilot never fills logins: sign in yourself, then click Fill on the application form.',
  EQUAL_OPPORTUNITY: 'This step asks equal-opportunity questions (gender, ethnicity, disability, veteran status). Those answers are always yours, so JobPilot leaves this step alone.',
};

// Workday moves between steps without a new page load, and Chrome's one-click access can end in between. Allowing
// JobPilot on Workday sites once (an optional, revocable permission) lets Fill work on every step.
const WORKDAY_ORIGINS = ['https://*.myworkdayjobs.com/*', 'https://*.myworkdaysite.com/*'];
async function offerWorkdayAccess() {
  if (await chrome.permissions.contains({ origins: WORKDAY_ORIGINS }).catch(() => true)) return;
  if (filledList.querySelector('[data-workday-access]')) return;
  const row = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary';
  button.dataset.workdayAccess = '1';
  button.textContent = 'Allow JobPilot on Workday sites (so Fill works on every step)';
  // Chrome shows the prompt only during the click, so request before anything else awaits.
  button.addEventListener('click', () => chrome.permissions.request({ origins: WORKDAY_ORIGINS }).then((granted) => {
    status.textContent = granted ? 'Allowed. Click Fill on each Workday step.' : 'Not allowed. Click the JobPilot icon on each step instead.';
    if (granted) row.remove();
  }).catch(() => undefined));
  row.append(button);
  filledList.append(row);
}

// Supported ATS hosts are exactly the HTTPS entries of optional_host_permissions: Chrome can only ask for hosts listed there.
const atsPatterns = (chrome.runtime.getManifest().optional_host_permissions || []).filter((pattern) => pattern.startsWith('https://'));

// The browser hides forms embedded from another site; a supported ATS can be allowed once, anything else opens in its own tab.
function embeddedFormRow(src) {
  const host = new URL(src).hostname;
  const pattern = `https://${host}/*`;
  const row = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'secondary';
  if (atsPatterns.includes(pattern)) {
    button.textContent = `Allow JobPilot on ${host} and fill its form`;
    // Chrome shows the prompt only during the click, so request before anything else awaits.
    button.addEventListener('click', () => chrome.permissions.request({ origins: [pattern] }).then((granted) => {
      if (!granted) { status.textContent = `JobPilot was not allowed on ${host}. You can open the form in its own tab instead.`; return; }
      return fillActiveForm();
    }).catch((error) => { status.textContent = error instanceof Error ? error.message : 'Could not fill this form.'; }));
  } else {
    button.textContent = `Open embedded form from ${host} in its own tab`;
    button.addEventListener('click', () => chrome.tabs.create({ url: src }));
  }
  row.append(button);
  return row;
}

async function disconnect() {
  const credential = await loadCredential();
  if (credential) {
    await fetch(`${credential.apiOrigin}/api/v1/extension/auth/revoke`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential.accessToken}` },
    });
  }
  await chrome.storage.session.remove(['accessToken', 'expiresAt', 'scopes', 'apiOrigin', 'lastSessionId']);
  captureButton.disabled = true;
  fillSection.hidden = true;
  filledList.replaceChildren();
  disconnectButton.hidden = true;
  review.hidden = true;
  captured = null;
  activeTabUrl = null;
  idempotencyKey = null;
  connection.textContent = 'Not connected';
  status.textContent = 'Disconnected.';
}

connectButton.addEventListener('click', async () => {
  connectButton.disabled = true;
  try {
    if (pendingAuthorization) await completeAuthorization();
    else await prepareAuthorization();
  } catch (error) {
    pendingAuthorization = null;
    connectButton.textContent = 'Connect account';
    status.textContent = error instanceof Error ? error.message : 'Could not connect.';
  } finally { connectButton.disabled = false; }
});
captureButton.addEventListener('click', async () => {
  captureButton.disabled = true;
  try { await capture(); }
  catch (error) { status.textContent = error instanceof Error ? error.message : 'Could not capture the page.'; }
  finally { captureButton.disabled = false; }
});
consent.addEventListener('change', () => { sendButton.disabled = !consent.checked || !captured; });
sendButton.addEventListener('click', async () => {
  sendButton.disabled = true;
  try { await sendSnapshot(); }
  catch (error) {
    status.textContent = error instanceof Error ? error.message : 'Could not send the job page.';
    sendButton.disabled = !consent.checked;
  }
});
fillButton.addEventListener('click', async () => {
  fillButton.disabled = true;
  try { await fillActiveForm(); }
  catch (error) { status.textContent = error instanceof Error ? error.message : 'Could not fill this form.'; }
  finally { fillButton.disabled = false; }
});
disconnectButton.addEventListener('click', async () => {
  disconnectButton.disabled = true;
  try { await disconnect(); }
  catch (error) { status.textContent = 'Could not revoke the extension token. Remove the extension session from JobPilot and retry.'; }
  finally { disconnectButton.disabled = false; }
});

void loadCredential().then((credential) => {
  if (credential) {
    captureButton.disabled = false;
    disconnectButton.hidden = false;
    fillSection.hidden = false;
    connection.textContent = 'Connected for this browser session';
  }
}).catch(() => { connection.textContent = 'Not connected'; });

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { openStagehandSession } from '../packages/browser-prefill/src/stagehand-session.ts';
import { PREFILL_CONSENT_SCOPE, SUBMIT_CONSENT_SCOPE, runPrefillRehearsal, type BrowserSession, type RehearsalInput } from '../packages/browser-prefill/src/prefill-rehearsal.ts';

// Approved submit on a site without its own adapter (ADR-0003), against real Chrome. Skipped without Chrome.
const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const SITE = 'https://careers.acme.ng/jobs/backend-engineer/apply';
const fields = `<label>Full name <input name="name" required></label><label>Email <input type="email" name="email" required></label>`;
const PAGES = {
  single: `<form method="post" action="/done">${fields}<button type="submit">Submit application</button></form>`,
  // Already says "thank you for your interest" before anything is sent, and answers the POST with the same page.
  sticky: `<p>Thank you for your interest in Acme.</p><form method="post" action="/same">${fields}<button type="submit">Apply</button></form>`,
  multiStep: `<p>Step 1 of 3</p><form method="post" action="/done">${fields}<button type="button">Next</button><button type="submit">Submit</button></form>`,
  signIn: `<form method="post" action="/done">${fields}<label>Password <input type="password" name="pw"></label><button type="submit">Apply</button></form>`,
};

async function serve(page: keyof typeof PAGES): Promise<{ server: Server; url: string; posts: () => number }> {
  let posts = 0;
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    if (request.method === 'POST') { posts += 1; return response.end(request.url === '/done' ? '<h1>Application received</h1><p>We have received your application.</p>' : `<!doctype html><body>${PAGES[page]}</body>`); }
    response.end(`<!doctype html><body>${PAGES[page]}</body>`);
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  return { server, url: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/`, posts: () => posts };
}

/** Fills the local page as if it were SITE (a public form), first as a review, then as the approved submit. */
async function reviewThenSubmit(page: keyof typeof PAGES, options: { approve?: boolean; publicAtSubmit?: boolean } = {}) {
  const fixture = await serve(page);
  const stamp = new Date().toISOString();
  let checks = 0;
  const base: RehearsalInput = {
    userId: 'u1', sessionId: 's1', jobUrl: SITE, enabledAdapters: new Set(['generic-rehearsal']),
    consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: stamp },
    facts: [{ key: 'full name', value: 'Ada Lovelace', verified: true }, { key: 'email', value: 'ada@example.com', verified: true }],
    flags: { reuseAnswers: false, sensitiveDefaults: false, submit: true, submitAdapters: new Set(['generic-rehearsal']) },
    // The 3rd public-address check happens right before the click (open, landed, before submit).
    isPublicUrl: async () => { checks += 1; return options.publicAtSubmit === false && checks >= 3 ? false : true; },
  };
  const open = async (): Promise<BrowserSession> => {
    const real = await openStagehandSession({ executablePath: chrome, headless: true, disableSandbox: Boolean(process.env.CI), allowSubmit: true });
    return { ...real, open: async () => { await real.open(fixture.url); return { finalUrl: SITE }; }, currentUrl: async () => SITE };
  };
  try {
    const review = await runPrefillRehearsal({ ...base, mode: 'REHEARSAL' }, open);
    assert.equal(fixture.posts(), 0, 'a review never posts');
    checks = 0;
    const submit = await runPrefillRehearsal({ ...base, mode: 'SUBMIT', approvedFingerprint: options.approve === false ? null : review.planFingerprint,
      submitConsent: { userId: 'u1', sessionId: 's1', scope: SUBMIT_CONSENT_SCOPE, consentedAt: stamp } }, open);
    return { review, submit, posts: fixture.posts() };
  } finally { fixture.server.close(); }
}

const browser = { skip: chrome ? false : 'Chrome is not installed', timeout: 120_000 };

test('approved submit on an unknown single-page form: one POST, confirmed by the new page', browser, async () => {
  const { review, submit, posts } = await reviewThenSubmit('single');
  assert.equal(review.status, 'READY_FOR_REVIEW');
  assert.equal(submit.status, 'SUBMITTED', submit.reason);
  assert.equal(posts, 1);
});

test('wording already on the page is not a confirmation: SUBMISSION_UNKNOWN, never SUBMITTED', browser, async () => {
  const { submit, posts } = await reviewThenSubmit('sticky');
  assert.equal(posts, 1);
  assert.equal(submit.status, 'SUBMISSION_UNKNOWN');
  assert.equal(submit.submitted, false);
});

test('multi-step and sign-in forms on unknown sites are never clicked', browser, async () => {
  for (const page of ['multiStep', 'signIn'] as const) {
    const { submit, posts } = await reviewThenSubmit(page);
    assert.equal(posts, 0, page);
    assert.notEqual(submit.status, 'SUBMITTED', page);
    // A multi-step form stops at the button rules; a password field stops even earlier, at the sign-in check.
    assert.match(submit.reason, page === 'multiStep' ? /^Not submitted: This form has several steps/ : /asks you to sign in/, page);
  }
});

test('without an approved review, or when the page left the public internet, nothing is sent', browser, async () => {
  const unapproved = await reviewThenSubmit('single', { approve: false });
  assert.equal(unapproved.posts, 0);
  assert.match(unapproved.submit.reason, /never used on sites JobPilot does not recognise/);
  const moved = await reviewThenSubmit('single', { publicAtSubmit: false });
  assert.equal(moved.posts, 0);
  assert.notEqual(moved.submit.status, 'SUBMITTED');
});

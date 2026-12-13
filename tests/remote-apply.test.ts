import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { InstantApplyService } from '../packages/instant-apply/src/instant-apply-service.ts';
import { PrefillRehearsalService, type PrefillServiceDependencies } from '../packages/browser-prefill/src/prefill-service.ts';
import { AUTOPILOT_OFF } from '../packages/browser-prefill/src/autopilot.ts';
import { planFingerprint, resolveAtsTarget, type BrowserSession, type FieldReport, type PrefillAdapterId } from '../packages/browser-prefill/src/prefill-rehearsal.ts';
import type { FormField } from '../packages/browser-prefill/src/field-plan.ts';
import { RemoteApplyError, RemoteApplyService, REMOTE_REQUESTS_PER_HOUR, type RemoteApplyDependencies } from '../packages/remote-apply/src/remote-apply-service.ts';
import { findApplyEmail, gmailComposeUrl } from '../packages/remote-apply/src/email-apply.ts';
import { BillingError } from '../packages/billing/src/billing-service.ts';
import { normalizeQuestion } from '../packages/application-answers/src/answers.ts';

const LEVER = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const BASE_FIELDS: FormField[] = [
  { ref: '0', label: 'Full name', kind: 'text', required: true, currentValue: '' },
  { ref: '1', label: 'Email', kind: 'email', required: true, currentValue: '' },
];

/** A fake employer form: fields can change between opens, and every submit click is counted. */
function fakeForm() {
  const state = { fields: [...BASE_FIELDS], clicks: 0, opens: 0, confirm: true };
  const open = async (): Promise<BrowserSession> => {
    const values = new Map<string, string>();
    state.opens += 1;
    return {
      open: async (url) => ({ finalUrl: url }), detectChallenge: async () => 'NONE', listFields: async () => state.fields.map((field) => ({ ...field })),
      fill: async (ref, value) => { values.set(ref, value); }, selectOption: async () => undefined, upload: async () => undefined,
      readValue: async (ref) => values.get(ref) ?? '', screenshot: async () => new Uint8Array([137, 80, 78, 71]), close: async () => undefined,
      submit: async () => {
        state.clicks += 1;
        return state.confirm ? { finalUrl: `${LEVER}/thanks`, pageText: 'Application submitted. Thank you for applying!' } : { finalUrl: `${LEVER}/apply`, pageText: 'Apply' };
      },
    };
  };
  return { state, open };
}

async function setup(options: { mode?: 'MANUAL' | 'APPROVAL_REQUIRED' | 'AUTONOMOUS'; submitFlag?: boolean; profiles?: number; description?: string; notAJob?: string;
  prefill?: Partial<PrefillServiceDependencies>; remote?: Partial<RemoteApplyDependencies> } = {}) {
  const store = new SqliteStore(':memory:');
  const auth = new AuthService(store);
  const ada = await auth.register('remote-ada@example.com', 'correct-horse-battery-42');
  const ben = await auth.register('remote-ben@example.com', 'correct-horse-battery-43');
  const form = fakeForm();
  const mode = { value: options.mode ?? 'APPROVAL_REQUIRED' };
  const submitFlag = options.submitFlag ?? true;
  const flags = { ...AUTOPILOT_OFF, submit: submitFlag, submitAdapters: new Set<PrefillAdapterId>(submitFlag ? ['lever-rehearsal'] : []) };
  const prefill = new PrefillRehearsalService(store, {
    enabledAdapters: () => new Set<PrefillAdapterId>(['lever-rehearsal']),
    openSession: form.open,
    loadInputs: async () => ({ facts: [{ key: 'full name', value: 'Ada Lovelace', verified: true }, { key: 'email', value: 'ada@example.com', verified: true }], materials: {} }),
    autopilot: () => flags,
    userAllowsSubmit: async () => mode.value === 'AUTONOMOUS',
    userAllowsApprovedSubmit: async () => mode.value !== 'MANUAL',
    ...options.prefill,
  });
  const instantApply = new InstantApplyService(store, {
    validateUrl: async (value) => new URL(value),
    extract: async (sourceUrl) => ({ notAJob: options.notAJob, method: 'JSON_LD', contentHash: 'hash', job: { title: 'Platform Engineer', company: 'Acme', location: 'Remote',
      description: options.description ?? 'Build things.', employmentType: 'FULL_TIME', datePosted: null, requirements: [], sourceUrl, finalUrl: sourceUrl } }),
  });
  const selected = new Map<string, string>();
  const profileCount = options.profiles ?? 1;
  const remote = new RemoteApplyService(store, {
    instantApply, prefill,
    candidateProfiles: {
      getSessionProfile: async (_u: string, _t: string, sessionId: string) => (selected.has(sessionId) ? { profileId: selected.get(sessionId) } : null) as never,
      list: async () => Array.from({ length: profileCount }, (_, index) => ({ id: `profile-${index}` })) as never,
      selectForSession: async (_u: string, _t: string, sessionId: string, profileId: string) => { selected.set(sessionId, profileId); return null as never; },
    },
    billing: { assertWithinLimit: async () => undefined },
    submitEnabledFor: (adapterId) => flags.submit && flags.submitAdapters.has(adapterId),
    userAllowsApprovedSubmit: async () => mode.value !== 'MANUAL',
    ...options.remote,
  });
  /** Runs every background step until nothing changes: extraction, fills, submits and request transitions. */
  const settle = async () => {
    for (let round = 0; round < 10; round += 1) {
      const moved = await remote.advance();
      let extracted = false;
      while (await instantApply.processOne('test-worker')) extracted = true;
      await prefill.processPending();
      if (!moved && !extracted && !(await remote.advance())) return;
    }
  };
  const create = (url = LEVER, who = ada) => remote.create(who.userId, who.tenantId, { channel: 'telegram', chatId: '42', url });
  return { store, ada, ben, form, mode, remote, prefill, settle, create };
}

test('a job link is filled, reviewed and, once approved, submitted exactly once', async () => {
  const ctx = await setup();
  try {
    const { request, created } = await ctx.create();
    assert.equal(created, true);
    assert.equal(request.state, 'RECEIVED');
    await ctx.settle();
    const review = await ctx.remote.view(ctx.ada.userId, ctx.ada.tenantId, request.id);
    assert.equal(review?.state, 'REVIEW');
    assert.deepEqual(review?.job, { title: 'Platform Engineer', company: 'Acme' });
    assert.equal(review?.formUrl, `${LEVER}/apply`);
    assert.deepEqual(review?.fill, { total: 2, filled: 2, verified: 2, aiDrafted: 0, needsYou: [] });
    assert.equal(review?.canApprove, true);
    assert.equal(review?.hasScreenshot, true);
    assert.equal(ctx.form.state.clicks, 0, 'a review never clicks submit');
    assert.deepEqual((await ctx.remote.pendingNotifications('telegram')).map((item) => item.state), ['REVIEW']);
    await ctx.remote.markNotified(request.id, 'REVIEW');
    assert.equal((await ctx.remote.pendingNotifications('telegram')).length, 0);

    const approving = await ctx.remote.approve(ctx.ada.userId, ctx.ada.tenantId, request.id);
    assert.equal(approving.state, 'SUBMITTING');
    await assert.rejects(ctx.remote.approve(ctx.ada.userId, ctx.ada.tenantId, request.id), (error: RemoteApplyError) => error.code === 'CONFLICT', 'a second tap is refused');
    await ctx.settle();
    const done = await ctx.remote.get(ctx.ada.userId, ctx.ada.tenantId, request.id);
    assert.equal(done?.state, 'SUBMITTED');
    assert.equal(ctx.form.state.clicks, 1);
    const submitRun = await ctx.store.queryOne<{ approvedFrom: string; submitted: number }>('SELECT approved_from AS "approvedFrom",submitted FROM prefill_rehearsals WHERE id=$1', [done!.submitRehearsalId]);
    assert.equal(submitRun?.approvedFrom, request.rehearsalId ?? done?.rehearsalId);
    assert.equal(submitRun?.submitted, 1);
    await assert.rejects(ctx.remote.skip(ctx.ada.userId, ctx.ada.tenantId, request.id), (error: RemoteApplyError) => error.code === 'CONFLICT');

    // The same link sent again later is a new request, but the same application is never sent twice.
    const again = (await ctx.create()).request;
    await ctx.settle();
    await assert.rejects(ctx.remote.approve(ctx.ada.userId, ctx.ada.tenantId, again.id), /already submitted/);
    assert.equal(ctx.form.state.clicks, 1);
  } finally { ctx.store.close(); }
});

test('a link that is not a job says so and how to overrule it', async () => {
  const ctx = await setup({ notAJob: 'This looks like a product page, not a job.' });
  try {
    const { request } = await ctx.create();
    await ctx.settle();
    const done = await ctx.remote.get(ctx.ada.userId, ctx.ada.tenantId, request.id);
    assert.equal(done?.state, 'FAILED');
    assert.match(done!.message!, /product page[\s\S]*use it anyway/);
  } finally { ctx.store.close(); }
});

test('a form that changed after the review is not submitted', async () => {
  const ctx = await setup();
  try {
    const { request } = await ctx.create();
    await ctx.settle();
    // The employer adds a question between the review and the approval.
    ctx.form.state.fields = [...BASE_FIELDS, { ref: '2', label: 'Portfolio URL', kind: 'url', required: false, currentValue: '' }];
    await ctx.remote.approve(ctx.ada.userId, ctx.ada.tenantId, request.id);
    await ctx.settle();
    const after = await ctx.remote.get(ctx.ada.userId, ctx.ada.tenantId, request.id);
    assert.equal(after?.state, 'NEEDS_YOU');
    assert.match(after?.message ?? '', /changed since you reviewed/);
    assert.equal(ctx.form.state.clicks, 0);
  } finally { ctx.store.close(); }
});

test('an unconfirmed submit is SUBMISSION_UNKNOWN and is never retried', async () => {
  const ctx = await setup();
  try {
    ctx.form.state.confirm = false;
    const { request } = await ctx.create();
    await ctx.settle();
    await ctx.remote.approve(ctx.ada.userId, ctx.ada.tenantId, request.id);
    await ctx.settle();
    assert.equal((await ctx.remote.get(ctx.ada.userId, ctx.ada.tenantId, request.id))?.state, 'SUBMISSION_UNKNOWN');
    await ctx.settle();
    assert.equal(ctx.form.state.clicks, 1);
  } finally { ctx.store.close(); }
});

test('approval is refused in Manual mode, when the operator turned submit off, and for other users', async () => {
  for (const [label, options, expected] of [
    ['manual mode', { mode: 'MANUAL' as const }, /Manual/],
    ['operator switch off', { submitFlag: false }, /turned off/],
  ] as const) {
    const ctx = await setup(options);
    try {
      const { request } = await ctx.create();
      await ctx.settle();
      const view = await ctx.remote.view(ctx.ada.userId, ctx.ada.tenantId, request.id);
      assert.equal(view?.state, 'REVIEW', label);
      assert.equal(view?.canApprove, false, label);
      assert.match(view?.approveBlockedReason ?? '', expected, label);
      await assert.rejects(ctx.remote.approve(ctx.ada.userId, ctx.ada.tenantId, request.id), (error: RemoteApplyError) => error.code === 'DISABLED', label);
      assert.equal((await ctx.remote.get(ctx.ada.userId, ctx.ada.tenantId, request.id))?.state, 'REVIEW', `${label}: still reviewable`);
      assert.equal(ctx.form.state.clicks, 0, label);
    } finally { ctx.store.close(); }
  }
  const ctx = await setup();
  try {
    const { request } = await ctx.create();
    await ctx.settle();
    assert.equal(await ctx.remote.view(ctx.ben.userId, ctx.ben.tenantId, request.id), null);
    assert.equal(await ctx.remote.screenshot(ctx.ben.userId, ctx.ben.tenantId, request.id), null);
    await assert.rejects(ctx.remote.approve(ctx.ben.userId, ctx.ben.tenantId, request.id), (error: RemoteApplyError) => error.code === 'NOT_FOUND');
    await assert.rejects(ctx.remote.skip(ctx.ben.userId, ctx.ben.tenantId, request.id), (error: RemoteApplyError) => error.code === 'NOT_FOUND');
    assert.deepEqual(await ctx.remote.list(ctx.ben.userId, ctx.ben.tenantId), []);
  } finally { ctx.store.close(); }
});

test('the same link while it is open is not filled twice; links are validated and rate limited', async () => {
  const ctx = await setup();
  try {
    const first = await ctx.create();
    const again = await ctx.create(`${LEVER}#apply`);
    assert.equal(again.created, false);
    assert.equal(again.request.id, first.request.id);
    for (const bad of ['', 'not a link', 'http://jobs.lever.co/acme/1', 'https://user:pass@jobs.lever.co/acme/1', `https://example.com/${'a'.repeat(2100)}`, 42]) {
      await assert.rejects(ctx.remote.create(ctx.ada.userId, ctx.ada.tenantId, { channel: 'telegram', chatId: '42', url: bad }),
        (error: RemoteApplyError) => error.code === 'VALIDATION', String(bad).slice(0, 40));
    }
    await assert.rejects(ctx.remote.create(ctx.ada.userId, ctx.ada.tenantId, { channel: 'telegram', url: LEVER }), (error: RemoteApplyError) => error.code === 'VALIDATION');
    for (let index = 1; index < REMOTE_REQUESTS_PER_HOUR; index += 1) await ctx.create(`https://jobs.lever.co/acme/${index}`);
    await assert.rejects(ctx.create('https://jobs.lever.co/acme/one-too-many'), (error: RemoteApplyError) => error.code === 'RATE_LIMITED');
    // Another user's quota is separate.
    assert.equal((await ctx.create(LEVER, ctx.ben)).created, true);
  } finally { ctx.store.close(); }
});

test('skipping stops a request; profiles and plan limits are explained instead of guessed', async () => {
  const skip = await setup();
  try {
    const { request } = await skip.create();
    await skip.settle();
    const skipped = await skip.remote.skip(skip.ada.userId, skip.ada.tenantId, request.id);
    assert.equal(skipped.state, 'SKIPPED');
    assert.equal((await skip.remote.pendingNotifications('telegram')).length, 0, 'the user already knows they skipped it');
    await assert.rejects(skip.remote.approve(skip.ada.userId, skip.ada.tenantId, request.id), (error: RemoteApplyError) => error.code === 'CONFLICT');
  } finally { skip.store.close(); }

  for (const [profiles, expected] of [[0, /Create a candidate profile/], [2, /more than one candidate profile/]] as const) {
    const ctx = await setup({ profiles });
    try {
      const { request } = await ctx.create();
      await ctx.settle();
      const after = await ctx.remote.get(ctx.ada.userId, ctx.ada.tenantId, request.id);
      assert.equal(after?.state, 'NEEDS_YOU');
      assert.match(after?.message ?? '', expected);
      assert.equal(ctx.form.state.opens, 0, 'no browser without a profile');
    } finally { ctx.store.close(); }
  }

  const limited = await setup({ remote: { billing: { assertWithinLimit: async () => { throw new BillingError('You used all 10 form fills this month.', 'PLAN_LIMIT'); } } } });
  try {
    const { request } = await limited.create();
    await limited.settle();
    const after = await limited.remote.get(limited.ada.userId, limited.ada.tenantId, request.id);
    assert.equal(after?.state, 'NEEDS_YOU');
    assert.match(after?.message ?? '', /form fills this month/);
  } finally { limited.store.close(); }
});

test('postings that ask for applications by email get a draft, never a send', async () => {
  const ctx = await setup({ description: 'Great role. To apply, send your CV and cover letter to careers@acme.io. Questions: privacy@acme.io' });
  try {
    const { request } = await ctx.create('https://acme.io/careers/platform-engineer');
    await ctx.settle();
    const view = await ctx.remote.view(ctx.ada.userId, ctx.ada.tenantId, request.id);
    assert.equal(view?.state, 'EMAIL_APPLY');
    assert.equal(view?.email?.to, 'careers@acme.io');
    assert.equal(view?.email?.subject, 'Application: Platform Engineer');
    const gmail = new URL(view!.email!.gmailUrl);
    assert.equal(gmail.hostname, 'mail.google.com');
    assert.equal(gmail.searchParams.get('to'), 'careers@acme.io');
    assert.ok(view?.email?.mailtoUrl.startsWith('mailto:careers@acme.io?subject='));
    assert.equal(ctx.form.state.opens, 0);
  } finally { ctx.store.close(); }

  const plain = await setup();
  try {
    const { request } = await plain.create('https://acme.io/careers/platform-engineer');
    await plain.settle();
    const after = await plain.remote.get(plain.ada.userId, plain.ada.tenantId, request.id);
    assert.equal(after?.state, 'NEEDS_YOU');
    assert.match(after?.message ?? '', /apply there: https:\/\/acme\.io\/careers\/platform-engineer/);
  } finally { plain.store.close(); }
});

test('findApplyEmail only takes an address the posting asks applications to go to', () => {
  assert.equal(findApplyEmail('Interested? Email your resume to Jobs@Acme.io.'), 'jobs@acme.io');
  assert.equal(findApplyEmail('<p>Send applications to hr&#64;acme.ng</p>'), 'hr@acme.ng');
  assert.equal(findApplyEmail('Apply on our site. Contact noreply@acme.io or privacy@acme.io about your data.'), null);
  assert.equal(findApplyEmail('Apply by email: you@example.com'), null, 'placeholder domains are ignored');
  assert.equal(findApplyEmail('Our office manager is ann@acme.io and we love coffee and long walks on the beach together every single afternoon.'), null);
  assert.equal(new URL(gmailComposeUrl('a@b.io', 'S & T', 'Line 1\nLine 2')).searchParams.get('body'), 'Line 1\nLine 2');
});

test('approving a fill is limited to a fresh, complete, latest review of the same form', async () => {
  // The run itself checks consent against the real clock, so the test clock starts now and only moves forward.
  let now = new Date();
  const ctx = await setup({ prefill: { now: () => now } });
  try {
    const { request } = await ctx.create();
    await ctx.settle();
    const reviewed = (await ctx.remote.get(ctx.ada.userId, ctx.ada.tenantId, request.id))!;
    assert.equal(reviewed.state, 'REVIEW');
    const submit = (approvedFrom: string, key: string, formUrl: string | null = null) => ctx.prefill.request({ userId: ctx.ada.userId, tenantId: ctx.ada.tenantId,
      sessionId: reviewed.sessionId!, sourceUrl: LEVER, formUrl, idempotencyKey: key, consent: true, mode: 'SUBMIT', submitConsent: true, approvedFrom });
    await assert.rejects(submit('not-a-run', 'k0'), /must name the reviewed fill/);
    await assert.rejects(submit('99999999-9999-4999-8999-999999999999', 'k1'), /not found/);
    await assert.rejects(submit(reviewed.rehearsalId!, 'k2', 'https://jobs.lever.co/other/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b'), /different form/);
    await assert.rejects(ctx.prefill.request({ userId: ctx.ada.userId, tenantId: ctx.ada.tenantId, sessionId: reviewed.sessionId!, sourceUrl: LEVER,
      idempotencyKey: 'k3', consent: true, mode: 'REHEARSAL', approvedFrom: reviewed.rehearsalId! }), /must name the reviewed fill/);
    now = new Date(now.getTime() + 25 * 60 * 60_000);
    await assert.rejects(submit(reviewed.rehearsalId!, 'k4'), /more than a day old/);
    // Ben cannot approve Ada's review, even with its id.
    await assert.rejects(ctx.prefill.request({ userId: ctx.ben.userId, tenantId: ctx.ben.tenantId, sessionId: reviewed.sessionId!, sourceUrl: LEVER,
      idempotencyKey: 'k5', consent: true, mode: 'SUBMIT', submitConsent: true, approvedFrom: reviewed.rehearsalId! }), /not found/);
  } finally { ctx.store.close(); }
});

test('the plan fingerprint follows values and fields, never exposes values, and ignores temporary upload paths', () => {
  const field = (overrides: Partial<FieldReport> = {}): FieldReport => ({ ref: '0', label: 'Email', kind: 'email', required: true, status: 'PLANNED', action: 'FILL',
    value: 'ada@example.com', source: { type: 'FACT', key: 'email' }, reason: '', filled: true, verified: true, locatedByAi: false, draftedByAi: false, ...overrides });
  const base = planFingerprint([field()]);
  assert.match(base, /^v1:[A-Za-z0-9_-]{43}$/);
  assert.equal(planFingerprint([field({ reason: 'different words', ref: '9' })]), base, 'refs and explanations do not matter');
  assert.notEqual(planFingerprint([field({ value: 'ada@other.org' })]), base);
  assert.notEqual(planFingerprint([field(), field({ label: 'Phone', kind: 'tel', value: '+234' })]), base);
  assert.ok(!base.includes('ada'));
  const upload = (path: string) => planFingerprint([field({ label: 'Resume', kind: 'file', action: 'UPLOAD', value: path, source: { type: 'MATERIAL', name: 'RESUME' } })]);
  assert.equal(upload('/tmp/jobpilot-abc/Ada CV.pdf'), upload('/tmp/jobpilot-xyz/Ada CV.pdf'));
  assert.notEqual(upload('/tmp/a/Ada CV.pdf'), upload('/tmp/a/Old CV.pdf'));
});

test('Workable postings resolve to their application form; look-alike hosts do not', () => {
  assert.deepEqual(resolveAtsTarget('https://apply.workable.com/huggingface/j/97904bac90/'), { adapterId: 'workable-rehearsal', formUrl: 'https://apply.workable.com/huggingface/j/97904BAC90/apply/' });
  assert.deepEqual(resolveAtsTarget('https://apply.workable.com/j/47DDC6EF15/apply?utm=x#top'), { adapterId: 'workable-rehearsal', formUrl: 'https://apply.workable.com/j/47DDC6EF15/apply/' });
  for (const url of ['https://apply.workable.com/huggingface/', 'https://apply.workable.com/huggingface/j/not-a-code!/', 'http://apply.workable.com/j/47DDC6EF15',
    'https://apply.workable.com.evil.io/j/47DDC6EF15', 'https://apply.workable.com:8443/j/47DDC6EF15']) {
    assert.equal(resolveAtsTarget(url), null, url);
  }
});

test('a submit queued just before a crash is found again, never reported as "nothing was submitted"', async () => {
  const ctx = await setup();
  try {
    const { request } = await ctx.create();
    await ctx.settle();
    await ctx.remote.approve(ctx.ada.userId, ctx.ada.tenantId, request.id);
    // Simulate a crash between queuing the submit run and saving its id on the request.
    await ctx.store.execute(`UPDATE remote_apply_requests SET submit_rehearsal_id=NULL,updated_at='2000-01-01T00:00:00.000Z' WHERE id=$1`, [request.id]);
    await ctx.settle();
    const done = await ctx.remote.get(ctx.ada.userId, ctx.ada.tenantId, request.id);
    assert.equal(done?.state, 'SUBMITTED');
    assert.ok(done?.submitRehearsalId);
    assert.equal(ctx.form.state.clicks, 1);
  } finally { ctx.store.close(); }
});

test('AI answers are shown in the review; approving submits exactly that text', async () => {
  const WHY = 'I build payment systems in TypeScript and want to do it for Acme customers in Lagos.';
  let approved = false;
  const approvedIds: string[] = [];
  const ctx = await setup({
    prefill: {
      loadInputs: async () => ({
        facts: [{ key: 'full name', value: 'Ada Lovelace', verified: true }, { key: 'email', value: 'ada@example.com', verified: true },
          // After approval the answer is an approved screening answer, exactly as prefill-runtime loads it.
          ...(approved ? [{ key: normalizeQuestion('Why do you want to work here?'), value: WHY, verified: true }] : [])],
        materials: {},
        draftAnswers: approved ? undefined : async () => [{ index: 0, text: WHY, factKeys: ['email'] }],
      }),
    },
    remote: {
      drafts: {
        forRun: async () => [{ id: 'material-1', answers: [{ question: 'Why do you want to work here?', answer: WHY }] }],
        approve: async (_u, _t, ids) => { approvedIds.push(...ids); approved = true; },
      },
    },
  });
  try {
    ctx.form.state.fields = [...BASE_FIELDS, { ref: '2', label: 'Why do you want to work here?', kind: 'textarea', required: true, currentValue: '' }];
    const { request } = await ctx.create();
    await ctx.settle();
    const review = await ctx.remote.view(ctx.ada.userId, ctx.ada.tenantId, request.id);
    assert.equal(review?.state, 'REVIEW', review?.message ?? '');
    assert.deepEqual(review?.aiAnswers, [{ question: 'Why do you want to work here?', answer: WHY }]);
    assert.equal(review?.fill?.aiDrafted, 1);
    assert.equal(review?.canApprove, true, review?.approveBlockedReason ?? '');
    await ctx.remote.approve(ctx.ada.userId, ctx.ada.tenantId, request.id);
    assert.deepEqual(approvedIds, ['material-1']);
    await ctx.settle();
    const done = await ctx.remote.get(ctx.ada.userId, ctx.ada.tenantId, request.id);
    assert.equal(done?.state, 'SUBMITTED', done?.message ?? '');
    assert.equal(ctx.form.state.clicks, 1);
  } finally { ctx.store.close(); }

  // Without a way to show the answers, the fill is never approvable from a chat.
  const hidden = await setup({ prefill: { loadInputs: async () => ({ facts: [{ key: 'full name', value: 'Ada Lovelace', verified: true },
    { key: 'email', value: 'ada@example.com', verified: true }], materials: {}, draftAnswers: async () => [{ index: 0, text: WHY, factKeys: ['email'] }] }) } });
  try {
    hidden.form.state.fields = [...BASE_FIELDS, { ref: '2', label: 'Why do you want to work here?', kind: 'textarea', required: true, currentValue: '' }];
    const { request } = await hidden.create();
    await hidden.settle();
    const view = await hidden.remote.view(hidden.ada.userId, hidden.ada.tenantId, request.id);
    assert.equal(view?.canApprove, false);
    assert.match(view?.approveBlockedReason ?? '', /written by AI/);
  } finally { hidden.store.close(); }
});

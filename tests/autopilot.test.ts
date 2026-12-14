import test from 'node:test';
import assert from 'node:assert/strict';
import { AUTOPILOT_OFF, autopilotFlagsFromEnv, findSavedAnswer, type AutopilotFlags } from '../packages/browser-prefill/src/autopilot.ts';
import { categorizeQuestion, normalizeQuestion, type SavedAnswer } from '../packages/application-answers/src/answers.ts';
import { planFields, type FormField } from '../packages/browser-prefill/src/field-plan.ts';
import {
  PREFILL_CONSENT_SCOPE, SUBMIT_CONSENT_SCOPE, classifySubmission, runPrefillRehearsal,
  type BrowserSession, type PrefillAdapterId, type RehearsalInput, type SubmitEvidence,
} from '../packages/browser-prefill/src/prefill-rehearsal.ts';
import { SubmitNotAttemptedError } from '../packages/browser-prefill/src/stagehand-submit.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { PrefillError, PrefillRehearsalService } from '../packages/browser-prefill/src/prefill-service.ts';
import { AnswerError, ApplicationAnswersService } from '../packages/application-answers/src/answers-service.ts';
import { SecretBox } from '../packages/security/src/secret-box.ts';
import { randomBytes } from 'node:crypto';

const ALL_ON: AutopilotFlags = { reuseAnswers: true, sensitiveDefaults: true, submit: true, submitAdapters: new Set<PrefillAdapterId>(['lever-rehearsal']) };
const field = (ref: string, label: string, extra: Partial<FormField> = {}): FormField => ({ ref, label, kind: 'text', required: false, currentValue: '', ...extra });
const answers: SavedAnswer[] = [
  { question: null, category: 'VISA_SPONSORSHIP', answer: 'No' },
  { question: null, category: 'SALARY', answer: '₦1,200,000 per month' },
  { question: null, category: 'EEO_GENDER', answer: 'Prefer not to say' },
  { question: 'how did you hear about this job', category: null, answer: 'LinkedIn' },
];

test('every autopilot flag is off unless explicitly enabled', () => {
  const off = autopilotFlagsFromEnv({});
  assert.deepEqual([off.reuseAnswers, off.sensitiveDefaults, off.submit, off.submitAdapters.size], [false, false, false, 0]);
  const on = autopilotFlagsFromEnv({ JOBPILOT_AUTOPILOT_SUBMIT: 'true', JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS: 'lever-rehearsal,bogus' });
  assert.equal(on.submit, true);
  assert.deepEqual([...on.submitAdapters], ['lever-rehearsal']);
  assert.equal(autopilotFlagsFromEnv({ JOBPILOT_AUTOPILOT_SUBMIT: '1' }).submit, false);
});

test('question categories cover sponsorship before work authorization', () => {
  assert.equal(categorizeQuestion('Will you now or in the future require sponsorship to be authorized to work?'), 'VISA_SPONSORSHIP');
  assert.equal(categorizeQuestion('Are you legally authorized to work in Nigeria?'), 'WORK_AUTHORIZATION');
  assert.equal(categorizeQuestion('What are your salary expectations?'), 'SALARY');
  assert.equal(categorizeQuestion('Gender'), 'EEO_GENDER');
  assert.equal(categorizeQuestion('Favourite colour'), null);
});

test('with flags off, saved answers change nothing and sensitive questions stay with the user', () => {
  const fields = [field('0', 'Do you require visa sponsorship?', { required: true }), field('1', 'How did you hear about this job? *')];
  const plan = planFields(fields, [], {}, { answers, flags: AUTOPILOT_OFF });
  assert.deepEqual(plan.map((item) => item.status), ['NEEDS_USER_INPUT', 'SKIPPED']);
  assert.equal(findSavedAnswer('Salary', true, answers, AUTOPILOT_OFF), null);
});

test('with flags on, user-set defaults and remembered answers are filled; declarations still are not', () => {
  const plan = planFields([
    field('0', 'Do you require visa sponsorship? cards[visa]', { required: true }),
    field('1', 'Salary expectations'),
    field('2', 'Gender', { kind: 'select', options: [{ value: 'm', text: 'Male' }, { value: 'x', text: 'Prefer not to say' }] }),
    field('3', 'How did you hear about this job? * source'),
    field('4', 'Are you a veteran?'),
    field('5', 'I confirm my salary information is accurate', { kind: 'checkbox', required: true }),
  ], [], {}, { answers, flags: ALL_ON });
  const by = Object.fromEntries(plan.map((item) => [item.ref, item]));
  assert.equal(by['0'].value, 'No');
  assert.equal(by['1'].value, '₦1,200,000 per month');
  assert.deepEqual([by['2'].action, by['2'].value], ['SELECT', 'x']);
  assert.equal(by['3'].value, 'LinkedIn');
  assert.equal(by['4'].status, 'NEEDS_USER_INPUT'); // no saved veteran default
  assert.equal(by['5'].status, 'NEEDS_USER_INPUT'); // checkbox declarations are never ticked
  const onlyReuse = planFields([field('0', 'Salary expectations')], [], {}, { answers, flags: { ...ALL_ON, sensitiveDefaults: false } });
  assert.equal(onlyReuse[0].status, 'NEEDS_USER_INPUT');
});

test('only a confirmation page counts as submitted', () => {
  const form = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/apply';
  assert.equal(classifySubmission({ finalUrl: form, pageText: 'Application submitted! Thanks for applying.' }, form), 'CONFIRMED');
  assert.equal(classifySubmission({ finalUrl: 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/thanks', pageText: '' }, form), 'CONFIRMED');
  assert.equal(classifySubmission({ finalUrl: form, pageText: 'This field is required.' }, form), 'UNKNOWN');
  assert.equal(classifySubmission({ finalUrl: form, pageText: '' }, form), 'UNKNOWN');
});

// ---------------------------------------------------------------------------------------------------

const LEVER = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
function session(fields: FormField[], submit?: () => Promise<SubmitEvidence>, challengeAfterFill = false) {
  const values = new Map<string, string>();
  let checks = 0;
  const state = { submits: 0 };
  const browser: BrowserSession = {
    open: async (url) => ({ finalUrl: url }),
    detectChallenge: async () => (challengeAfterFill && checks++ > 0 ? 'VISIBLE_CHALLENGE' : 'NONE'),
    listFields: async () => fields,
    fill: async (ref, value) => { values.set(ref, value); }, selectOption: async (ref, value) => { values.set(ref, value); },
    upload: async () => undefined, readValue: async (ref) => values.get(ref) ?? '',
    submit: submit ? async () => { state.submits += 1; return submit(); } : undefined,
    screenshot: async () => new Uint8Array([1]), close: async () => undefined,
  };
  return { browser, state };
}
const now = () => new Date().toISOString();
const submitInput = (extra: Partial<RehearsalInput> = {}): RehearsalInput => ({
  userId: 'u1', sessionId: 's1', jobUrl: LEVER, mode: 'SUBMIT', flags: ALL_ON, answers,
  facts: [{ key: 'email', value: 'ada@example.com', verified: true }],
  consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: now() },
  submitConsent: { userId: 'u1', sessionId: 's1', scope: SUBMIT_CONSENT_SCOPE, consentedAt: now() },
  enabledAdapters: new Set<PrefillAdapterId>(['lever-rehearsal']), ...extra,
});
const confirmed = async () => ({ finalUrl: `${LEVER}/apply`, pageText: 'Thank you for applying!' });
const formFields = [field('0', 'Email', { kind: 'email', required: true }), field('1', 'Do you require sponsorship?', { required: true })];

test('submit happens only when every gate passes, and a confirmation page marks it SUBMITTED', async () => {
  const ok = session(formFields, confirmed);
  const run = await runPrefillRehearsal(submitInput(), async () => ok.browser);
  assert.equal(run.status, 'SUBMITTED');
  assert.equal(run.submitted, true);
  assert.equal(ok.state.submits, 1);

  const gates: Array<[string, Partial<RehearsalInput>]> = [
    ['flag off', { flags: { ...ALL_ON, submit: false } }],
    ['adapter not allowed', { flags: { ...ALL_ON, submitAdapters: new Set() } }],
    ['no submit consent', { submitConsent: null }],
    ['expired submit consent', { submitConsent: { userId: 'u1', sessionId: 's1', scope: SUBMIT_CONSENT_SCOPE, consentedAt: '2020-01-01T00:00:00.000Z' } }],
    ['rehearsal mode', { mode: 'REHEARSAL' }],
    ['required answer missing', { answers: [] }],
  ];
  for (const [name, extra] of gates) {
    const blocked = session(formFields, confirmed);
    const result = await runPrefillRehearsal(submitInput(extra), async () => blocked.browser);
    assert.equal(blocked.state.submits, 0, name);
    assert.equal(result.submitted, false, name);
    assert.notEqual(result.status, 'SUBMITTED', name);
  }
});

test('ambiguous or interrupted submits are SUBMISSION_UNKNOWN, a challenge blocks, and a pre-click refusal is not unknown', async () => {
  const silent = await runPrefillRehearsal(submitInput(), async () => session(formFields, async () => ({ finalUrl: `${LEVER}/apply`, pageText: 'Please wait' })).browser);
  assert.equal(silent.status, 'SUBMISSION_UNKNOWN');
  assert.equal(silent.submitted, false);
  const crashed = await runPrefillRehearsal(submitInput(), async () => session(formFields, async () => { throw new Error('socket closed'); }).browser);
  assert.equal(crashed.status, 'SUBMISSION_UNKNOWN');
  const refused = await runPrefillRehearsal(submitInput(), async () => session(formFields, async () => { throw new SubmitNotAttemptedError('No submit button was found.'); }).browser);
  assert.equal(refused.status, 'NEEDS_USER_INPUT');
  assert.match(refused.reason, /Not submitted: No submit button/);
  const challenged = session(formFields, confirmed, true);
  const blocked = await runPrefillRehearsal(submitInput(), async () => challenged.browser);
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(challenged.state.submits, 0);
});

// ---------------------------------------------------------------------------------------------------

const userChoice = { autonomous: true };
async function serviceSetup(flags: AutopilotFlags, submit: () => Promise<SubmitEvidence> = confirmed) {
  const store = new SqliteStore(':memory:');
  const user = await new AuthService(store).register('autopilot@example.com', 'correct-horse-battery-42');
  const other = await new AuthService(store).register('autopilot-other@example.com', 'correct-horse-battery-43');
  const sessionId = '22222222-2222-4222-8222-222222222222';
  const stamp = now();
  await store.execute(`INSERT INTO instant_apply_sessions(id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,'jobs.lever.co','1',$5,'EXTRACTED',$5,$5)`, [sessionId, user.userId, user.tenantId, LEVER, stamp]);
  const browsers: Array<ReturnType<typeof session>> = [];
  const service = new PrefillRehearsalService(store, {
    enabledAdapters: () => new Set<PrefillAdapterId>(['lever-rehearsal']), autopilot: () => flags, userAllowsSubmit: async () => userChoice.autonomous,
    openSession: async () => { const created = session(formFields, submit); browsers.push(created); return created.browser; },
    loadInputs: async () => ({ facts: [{ key: 'email', value: 'ada@example.com', verified: true }], materials: {}, answers }),
  });
  const request = (key: string, extra: Record<string, unknown> = {}) => service.request({ userId: user.userId, tenantId: user.tenantId, sessionId, sourceUrl: LEVER, idempotencyKey: key, consent: true, mode: 'SUBMIT', submitConsent: true, ...extra });
  return { store, service, user, other, sessionId, request, submits: () => browsers.reduce((sum, item) => sum + item.state.submits, 0) };
}

test('the service refuses submit mode while autopilot is off', async () => {
  const ctx = await serviceSetup(AUTOPILOT_OFF);
  try {
    await assert.rejects(ctx.request('a'), (error: PrefillError) => error.code === 'PREFILL_DISABLED');
    assert.equal((await ctx.request('b', { mode: 'REHEARSAL', submitConsent: undefined })).record.mode, 'REHEARSAL');
  } finally { ctx.store.close(); }
});

test('the service submits once, records it, and refuses a second submission', async () => {
  const ctx = await serviceSetup(ALL_ON);
  try {
    await assert.rejects(ctx.request('x', { submitConsent: false }), (error: PrefillError) => error.code === 'VALIDATION');
    await ctx.request('first');
    await ctx.service.processPending();
    const done = await ctx.service.latest(ctx.user.userId, ctx.user.tenantId, ctx.sessionId);
    assert.deepEqual([done?.status, done?.submitted, done?.mode], ['SUBMITTED', true, 'SUBMIT']);
    assert.equal(ctx.submits(), 1);
    await assert.rejects(ctx.request('second'), (error: PrefillError) => error.code === 'CONFLICT');
  } finally { ctx.store.close(); }
});

test('a submit run that crashed is recorded as SUBMISSION_UNKNOWN and never re-run', async () => {
  const ctx = await serviceSetup(ALL_ON);
  try {
    const { record } = await ctx.request('crash');
    await ctx.store.execute(`UPDATE prefill_rehearsals SET status='RUNNING',attempts=1,lease_until='2020-01-01T00:00:00.000Z' WHERE id=$1`, [record.id]);
    await ctx.service.processPending();
    const done = await ctx.service.latest(ctx.user.userId, ctx.user.tenantId, ctx.sessionId);
    assert.equal(done?.status, 'SUBMISSION_UNKNOWN');
    assert.equal(ctx.submits(), 0);
    await assert.rejects(ctx.request('again'), (error: PrefillError) => error.code === 'CONFLICT');
  } finally { ctx.store.close(); }
});

test('the database refuses a submitted flag on anything but a SUBMITTED submit run', async () => {
  const ctx = await serviceSetup(ALL_ON);
  try {
    const { record } = await ctx.request('db', { mode: 'REHEARSAL', submitConsent: undefined });
    await assert.rejects(ctx.store.execute('UPDATE prefill_rehearsals SET submitted=1 WHERE id=$1', [record.id]));
  } finally { ctx.store.close(); }
});

test('autopilot submit is each user\'s choice, checked when queued and again when the run starts', async () => {
  const ctx = await serviceSetup(ALL_ON);
  try {
    userChoice.autonomous = false;
    await assert.rejects(ctx.request('off'), (error: PrefillError) => error.code === 'PREFILL_DISABLED' && /Autonomous/.test(error.message));
    userChoice.autonomous = true;
    await ctx.request('on');
    userChoice.autonomous = false; // the user switched back to manual before the worker ran
    await ctx.service.processPending();
    const done = await ctx.service.latest(ctx.user.userId, ctx.user.tenantId, ctx.sessionId);
    assert.equal(done?.submitted, false);
    assert.equal(ctx.submits(), 0);
    assert.match(done!.reason!, /Not submitted/);
  } finally { userChoice.autonomous = true; ctx.store.close(); }
});

test('saved answers are validated, upserted and tenant-scoped', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const auth = new AuthService(store);
    const a = await auth.register('answers-a@example.com', 'correct-horse-battery-42');
    const b = await auth.register('answers-b@example.com', 'correct-horse-battery-43');
    await assert.rejects(new ApplicationAnswersService(store).save(a.userId, a.tenantId, { category: 'SALARY', answer: '100' }), /ENCRYPTION_KEY/);
    const answersService = new ApplicationAnswersService(store, new SecretBox(randomBytes(32)));
    await assert.rejects(answersService.save(a.userId, a.tenantId, { category: 'SALARY' }), AnswerError);
    await assert.rejects(answersService.save(a.userId, a.tenantId, { category: 'NOT_A_CATEGORY', answer: 'x' }), AnswerError);
    await assert.rejects(answersService.save(a.userId, a.tenantId, { question: 'short', answer: 'x' }), AnswerError);
    await assert.rejects(answersService.save(a.userId, a.tenantId, { question: 'How did you hear about us?', category: 'SALARY', answer: 'x' }), AnswerError);
    await answersService.save(a.userId, a.tenantId, { category: 'SALARY', answer: '100' });
    const updated = await answersService.save(a.userId, a.tenantId, { category: 'SALARY', answer: '200' });
    const remembered = await answersService.save(a.userId, a.tenantId, { question: 'How did you hear about this job? *', answer: 'LinkedIn' });
    assert.equal(remembered.question, 'how did you hear about this job');
    assert.deepEqual((await answersService.list(a.userId, a.tenantId)).map((item) => item.answer).sort(), ['200', 'LinkedIn']);
    assert.equal(updated.answer, '200');
    assert.deepEqual(await answersService.list(b.userId, b.tenantId), []);
    await assert.rejects(answersService.delete(b.userId, b.tenantId, updated.id), AnswerError);
    await answersService.delete(a.userId, a.tenantId, updated.id);
    assert.equal((await answersService.list(a.userId, a.tenantId)).length, 1);
  } finally { store.close(); }
});

test('a general default never answers a question that turns it around, and never ticks a box', () => {
  const flags = { ...AUTOPILOT_OFF, reuseAnswers: true, sensitiveDefaults: true };
  const answers = [{ question: null, category: 'VISA_SPONSORSHIP' as const, answer: 'No' }, { question: null, category: 'WORK_AUTHORIZATION' as const, answer: 'Yes' }];
  const plan = (label: string, extra = {}, saved: Array<{ question: string | null; category: 'VISA_SPONSORSHIP' | 'WORK_AUTHORIZATION' | null; answer: string }> = answers) =>
    planFields([{ ref: '0', label, question: label, kind: 'radio', required: true, currentValue: '', options: ['Yes', 'No'].map((text) => ({ value: text, text })), ...extra }], [], {}, { answers: saved, flags })[0];
  assert.equal(plan('Will you require visa sponsorship?').value, 'No');
  const turned = 'Are you eligible to work in this country without requiring sponsorship?';
  assert.equal(plan(turned).status, 'NEEDS_USER_INPUT');
  assert.equal(plan(turned, {}, [...answers, { question: normalizeQuestion(turned), category: null, answer: 'Yes' }]).value, 'Yes', 'the user\'s answer to that very question is used');
  const box = { kind: 'checkbox' as const, options: [{ value: 'Yes', text: 'Yes' }] };
  assert.equal(plan('You may be asked to prove your right to work', box).status, 'NEEDS_USER_INPUT');
});

test('every question kept out of the categories for being turned around still counts as sensitive', async () => {
  const { SENSITIVE_QUESTION } = await import('../packages/matching/src/matching.ts');
  for (const question of ['Can you work here without sponsorship?', 'Are you authorised to work without restriction?', 'Can you start without a permit?', 'Are you eligible to work without a visa?']) {
    assert.equal(categorizeQuestion(question), null, question);
    assert.match(question, SENSITIVE_QUESTION);
  }
});

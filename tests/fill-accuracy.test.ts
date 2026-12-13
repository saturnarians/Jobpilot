import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { FillAccuracyService, FillReviewError, MIN_USERS_PER_SITE, summarize } from '../packages/browser-prefill/src/fill-accuracy.ts';
import { EVAL_PERSONA, parseUrlList, runEval, score, toMarkdown } from '../packages/browser-prefill/src/fill-eval.ts';
import type { BrowserSession } from '../packages/browser-prefill/src/prefill-rehearsal.ts';
import type { FormField } from '../packages/browser-prefill/src/field-plan.ts';

const f = (filled: boolean, verified: boolean, status: string, extra: Record<string, unknown> = {}) =>
  ({ label: 'x', kind: 'text', required: false, status, filled, verified, locatedByAi: false, source: null, reason: '', ...extra }) as never;

test('accuracy counts only reviewed runs; coverage counts fields that needed an answer', () => {
  const reviewed = { adapterId: 'lever-rehearsal', formUrl: 'https://jobs.lever.co/a/1/apply', status: 'READY_FOR_REVIEW', wrong: [1],
    fields: [f(true, true, 'PLANNED'), f(true, true, 'PLANNED', { locatedByAi: true }), f(false, false, 'SKIPPED'), f(false, false, 'NEEDS_USER_INPUT', { required: true })] };
  const unreviewed = { ...reviewed, wrong: null, fields: [f(true, true, 'PLANNED'), f(true, false, 'NEEDS_USER_INPUT')] };
  const blocked = { ...reviewed, status: 'BLOCKED', wrong: null, fields: [] };
  const stats = summarize([reviewed, unreviewed, blocked]);
  assert.equal(stats.runs, 3);
  assert.equal(stats.blocked, 1);
  assert.equal(stats.reviewedRuns, 1);
  assert.equal(stats.filledAndChecked, 3);
  assert.equal(stats.didNotStick, 1);
  assert.equal(stats.leftForYou, 1);
  assert.equal(stats.requiredLeftForYou, 1);
  assert.equal(stats.answerable, 5, 'skipped optional fields are not counted');
  assert.equal(stats.coverage, 0.6);
  assert.equal(stats.reviewedFilled, 2, 'the unreviewed run does not count toward accuracy');
  assert.equal(stats.accuracy, 0.5);
  assert.equal(stats.aiAccuracy, 0, 'the AI-matched field was the wrong one');
  assert.equal(summarize([unreviewed]).accuracy, null, 'no reviews, no accuracy number');
});

async function setup() {
  const store = new SqliteStore(':memory:');
  const auth = new AuthService(store);
  const users = [];
  for (const name of ['ada', 'ben', 'chi', 'dee']) users.push(await auth.register(`${name}@example.com`, 'correct horse battery staple'));
  const service = new FillAccuracyService(store);
  const now = new Date().toISOString();
  const addRun = async (user: { userId: string; tenantId: string }, formUrl: string, fields: unknown[], status = 'READY_FOR_REVIEW', adapter = 'greenhouse-rehearsal') => {
    const sessionId = randomUUID();
    const id = randomUUID();
    await store.execute(`INSERT INTO instant_apply_sessions(id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,'x','1',$5,'EXTRACTED',$5,$5)`, [sessionId, user.userId, user.tenantId, formUrl, now]);
    await store.execute(`INSERT INTO prefill_rehearsals(id,session_id,user_id,tenant_id,idempotency_key,form_url,adapter_id,consent_scope,consented_at,status,report_json,created_at,updated_at)
      VALUES($1,$2,$3,$4,$1,$5,$6,'PREFILL_REHEARSAL_NO_SUBMIT',$7,$8,$9,$7,$7)`, [id, sessionId, user.userId, user.tenantId, formUrl, adapter, now, status, JSON.stringify(fields)]);
    return { id, sessionId };
  };
  return { store, service, users, addRun };
}

test('a review is limited to the owner, a finished run, and fields JobPilot filled', async () => {
  const { store, service, users: [ada, ben], addRun } = await setup();
  const run = await addRun(ada, 'https://boards.greenhouse.io/acme/jobs/1', [f(true, true, 'PLANNED'), f(false, false, 'NEEDS_USER_INPUT')]);
  await assert.rejects(service.review(ben.userId, ben.tenantId, run.sessionId, run.id, []), (error: FillReviewError) => error.code === 'NOT_FOUND');
  await assert.rejects(service.review(ada.userId, ada.tenantId, run.sessionId, run.id, [1]), /Only fields JobPilot filled/);
  await assert.rejects(service.review(ada.userId, ada.tenantId, run.sessionId, run.id, 'all'), (error: FillReviewError) => error.code === 'VALIDATION');
  assert.deepEqual(await service.review(ada.userId, ada.tenantId, run.sessionId, run.id, [0, 0]), { wrongFields: [0] });
  assert.deepEqual(await service.reviewFor(ada.userId, ada.tenantId, run.id), [0]);
  assert.deepEqual((await service.review(ada.userId, ada.tenantId, run.sessionId, run.id, [])).wrongFields, [], 're-reviewing replaces the review');
  const queued = await addRun(ada, 'https://boards.greenhouse.io/acme/jobs/2', [], 'QUEUED');
  await assert.rejects(service.review(ada.userId, ada.tenantId, queued.sessionId, queued.id, []), (error: FillReviewError) => error.code === 'CONFLICT');
  store.close();
});

test('users see only their own numbers; operators see totals and only sites with enough users', async () => {
  const { store, service, users, addRun } = await setup();
  const big = 'https://boards.greenhouse.io/bigco/jobs/1';
  for (const user of users.slice(0, MIN_USERS_PER_SITE)) {
    const run = await addRun(user, big, [f(true, true, 'PLANNED'), f(true, true, 'PLANNED')]);
    await service.review(user.userId, user.tenantId, run.sessionId, run.id, user === users[0] ? [1] : []);
  }
  await addRun(users[3], 'https://jobs.lever.co/tinyco/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/apply', [f(true, true, 'PLANNED')], 'READY_FOR_REVIEW', 'lever-rehearsal');

  const mine = await service.forUser(users[0].userId, users[0].tenantId);
  assert.equal(mine.total.runs, 1);
  assert.equal(mine.total.accuracy, 0.5);
  assert.deepEqual(mine.bySite.map((site) => site.name), ['boards.greenhouse.io']);

  const ops = await service.forOperators();
  assert.equal(ops.users, 4);
  assert.equal(ops.total.runs, 4);
  assert.equal(ops.total.reviewedRuns, 3);
  assert.equal(ops.total.accuracy, 0.833);
  assert.deepEqual(ops.byPortal.map((portal) => portal.name).sort(), ['greenhouse', 'lever']);
  assert.equal(ops.bySite[0].name, 'boards.greenhouse.io');
  assert.match(ops.bySite[1].name, /other sites/, 'a site used by one person is folded in, so it cannot point at them');
  const text = JSON.stringify(ops);
  for (const user of users) assert.ok(!text.includes(user.userId), 'no user ids in the operator view');
  assert.ok(!text.includes('tinyco'));
  store.close();
});

// ---- Live evaluation harness (with a fake browser) ----------------------------------------------------------------

class FakeSession implements BrowserSession {
  values = new Map<string, string>();
  fields: FormField[];
  constructor(fields: FormField[]) { this.fields = fields; }
  async open(url: string) { return { finalUrl: url }; }
  async detectChallenge() { return 'NONE' as const; }
  async listFields() { return this.fields; }
  async fill(ref: string, value: string) { this.values.set(ref, ref === '2' ? '' : value); } // field 2 refuses the value
  async selectOption(ref: string, value: string) { this.values.set(ref, value); }
  async upload(ref: string, path: string) { this.values.set(ref, path); }
  async readValue(ref: string) { return this.values.get(ref) ?? ''; }
  async screenshot() { return new Uint8Array([7]); }
  async close() {}
}

test('the eval runs rehearsals with the made-up applicant, reports per field, and scores after review', async () => {
  const field = (ref: string, label: string, extra: Partial<FormField> = {}): FormField => ({ ref, label, kind: 'text', required: false, currentValue: '', ...extra });
  const saved: string[] = [];
  const urls = parseUrlList('# a comment\nhttps://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b\n\nhttps://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b\nhttps://www.linkedin.com/jobs/view/1');
  assert.equal(urls.length, 2, 'duplicates and comments dropped');
  const report = await runEval(urls, {
    openSession: async () => new FakeSession([field('0', 'Full name', { required: true }), field('1', 'Email'), field('2', 'Phone', { required: true }), field('3', 'Date of birth')]),
    enabledAdapters: new Set(['lever-rehearsal']), isPublicUrl: async () => true,
    saveScreenshot: async (index, site) => { saved.push(`${index}-${site}`); return `${index}.png`; },
  });
  assert.equal(report.cases.length, 2);
  assert.equal(report.cases[0].status, 'NEEDS_USER_INPUT', 'phone did not stick, the date of birth is left for the user');
  assert.equal(report.cases[1].status, 'BLOCKED', 'LinkedIn is never filled');
  assert.deepEqual(saved, ['0-jobs.lever.co']);
  const fields = report.cases[0].fields;
  assert.equal(fields[0].value, EVAL_PERSONA.find((fact) => fact.key === 'full name')!.value);
  assert.equal(fields[2].filled && !fields[2].verified, true);
  assert.equal(report.total.didNotStick, 1);
  assert.equal(report.total.accuracy, null, 'no review yet');
  assert.match(toMarkdown(report), /Nothing was submitted/);

  report.cases[0].wrong = [1];
  const scored = score(report);
  assert.equal(scored.total.reviewedRuns, 1);
  assert.equal(scored.total.accuracy, 0.5);
  assert.match(toMarkdown(scored), /✗ wrong/);
});

test('--drafts: open questions get drafts per posting, marked in the report for review', async () => {
  const field = (ref: string, label: string, extra: Partial<FormField> = {}): FormField => ({ ref, label, kind: 'text', required: false, currentValue: '', ...extra });
  const asked: Array<{ site: string; questions: string[] }> = [];
  const report = await runEval(['https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b'], {
    openSession: async () => new FakeSession([field('0', 'Full name'), field('1', 'Why do you want to join us?', { kind: 'textarea', required: true })]),
    enabledAdapters: new Set(['lever-rehearsal']), isPublicUrl: async () => true,
    draftAnswersFor: (_url, site) => async (questions) => { asked.push({ site, questions }); return [{ index: 0, text: 'Six years on payment systems.', factKeys: ['years of experience'] }]; },
  });
  assert.deepEqual(asked, [{ site: 'jobs.lever.co', questions: ['Why do you want to join us?'] }]);
  const draft = report.cases[0].fields[1];
  assert.equal(draft.draftedByAi, true);
  assert.equal(draft.value, 'Six years on payment systems.');
  assert.equal(report.drafts, true);
  const markdown = toMarkdown(report);
  assert.match(markdown, /AI drafts: on \(1 drafted\)/);
  assert.match(markdown, /\*\*AI draft\*\*/);
});

test('the live check gives every portal a verdict and says what to fix', async () => {
  const { portalVerdicts, unreadableLabel, verdictsMarkdown } = await import('../packages/browser-prefill/src/fill-eval.ts');
  const field = (label: string, over: Record<string, unknown> = {}) => ({ label, kind: 'text', required: true, status: 'PLANNED', filled: true, verified: true,
    locatedByAi: false, reason: '', value: 'x', source: 'email', ...over });
  const item = (adapter: string, status: string, fields: unknown[], reason = '') => ({ url: `https://x/${adapter}`, formUrl: null, adapter, site: 'x', status, reason,
    fields, screenshot: null, wrong: null, durationMs: 1 });
  const report = { startedAt: '', persona: '', ai: false, total: {} as never, byPortal: [], cases: [
    item('greenhouse', 'READY_FOR_REVIEW', [field('Email'), field('q_9', { filled: false, verified: false, status: 'NEEDS_USER_INPUT' })]),
    item('lever', 'READY_FOR_REVIEW', [field('Email', { verified: false })]),
    item('workable', 'BLOCKED', [], 'The portal shows a verification check. Continue yourself.'),
    item('jobvite', 'FAILED', [], 'No application form was found on the page.'),
  ] } as never;
  const verdicts = Object.fromEntries(portalVerdicts(report, ['greenhouse', 'lever', 'workable', 'jobvite', 'personio']).map((item) => [item.portal, item]));
  assert.equal(verdicts.greenhouse.verdict, 'PASS');
  assert.match(verdicts.greenhouse.why, /1 field\(s\) without a readable label/);
  assert.equal(verdicts.lever.verdict, 'FAIL');
  assert.match(verdicts.lever.why, /email not filled/);
  assert.equal(verdicts.workable.verdict, 'STOPPED');
  assert.equal(verdicts.jobvite.verdict, 'FAIL');
  assert.match(verdicts.jobvite.why, /No application form/);
  assert.equal(verdicts.personio.verdict, 'NOT TESTED');
  assert.match(verdictsMarkdown(Object.values(verdicts)), /\| lever \| \*\*FAIL\*\* \|/);
  for (const label of ['', 'q_9', 'input-12', 'field[3]']) assert.ok(unreadableLabel(label), label);
  for (const label of ['email', 'First name', 'Phone number *']) assert.ok(!unreadableLabel(label), label);
});

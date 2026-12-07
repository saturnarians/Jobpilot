import test from 'node:test';
import assert from 'node:assert/strict';
import type { FormField } from '../packages/browser-prefill/src/field-plan.ts';
import {
  isOpenQuestion, PREFILL_CONSENT_SCOPE, runPrefillRehearsal, SUBMIT_CONSENT_SCOPE, summarizeForAudit,
  type AnswerDrafter, type BrowserSession, type PrefillAdapterId, type RehearsalInput,
} from '../packages/browser-prefill/src/prefill-rehearsal.ts';
import type { AutopilotFlags } from '../packages/browser-prefill/src/autopilot.ts';

const LEVER = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const field = (ref: string, label: string, extra: Partial<FormField> = {}): FormField => ({ ref, label, kind: 'text', required: false, currentValue: '', ...extra });
const facts = [
  { key: 'full name', value: 'Ada Lovelace', verified: true },
  { key: 'email', value: 'ada@example.com', verified: true },
];

class FakeSession implements BrowserSession {
  values = new Map<string, string>();
  submits = 0;
  fields: FormField[];
  constructor(fields: FormField[]) { this.fields = fields; }
  async open(url: string) { return { finalUrl: url }; }
  async detectChallenge() { return 'NONE' as const; }
  async listFields() { return this.fields; }
  async fill(ref: string, value: string) { this.values.set(ref, value); }
  async selectOption(ref: string, value: string) { this.values.set(ref, value); }
  async upload(ref: string, path: string) { this.values.set(ref, path); }
  async readValue(ref: string) { return this.values.get(ref) ?? ''; }
  async submit() { this.submits++; return { finalUrl: `${LEVER}/thanks`, pageText: 'Thanks for applying' }; }
  async screenshot() { return new Uint8Array([1]); }
  async close() {}
}

const now = () => new Date().toISOString();
const input = (extra: Partial<RehearsalInput> = {}): RehearsalInput => ({
  userId: 'u1', sessionId: 's1', jobUrl: LEVER, facts,
  consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: now() },
  enabledAdapters: new Set<PrefillAdapterId>(['lever-rehearsal']),
  ...extra,
});

const FORM = [
  field('0', 'Full name', { required: true }),
  field('1', 'Email', { kind: 'email', required: true }),
  field('2', 'Why do you want to work at Acme?', { kind: 'textarea', required: true }),
  field('3', 'Do you require visa sponsorship?', { required: true }),
  field('4', 'Describe a system you designed', { kind: 'textarea' }),
  field('5', 'Phone'),
];

test('open questions are told apart from short fact fields and sensitive questions', () => {
  assert.equal(isOpenQuestion('Why do you want to work here?', 'text'), true);
  assert.equal(isOpenQuestion('Tell us about a project you are proud of', 'text'), true);
  assert.equal(isOpenQuestion('Anything else you would like to share', 'textarea'), true);
  assert.equal(isOpenQuestion('Portfolio URL', 'text'), false, 'short fact field');
  assert.equal(isOpenQuestion('Phone', 'textarea'), false, 'too short to be a question');
  assert.equal(isOpenQuestion('What are your salary expectations?', 'textarea'), false, 'salary stays with the user');
  assert.equal(isOpenQuestion('Do you require visa sponsorship?', 'text'), false, 'visa stays with the user');
  assert.equal(isOpenQuestion('Why do you want to join?', 'select'), false, 'only free text is drafted');
});

test('only unmatched open questions go to the drafter; drafts are filled, read back and marked for review', async () => {
  const sent: string[][] = [];
  const draftAnswers: AnswerDrafter = async (questions) => {
    sent.push(questions);
    return [{ index: 0, text: 'I build payment systems, which is what Acme does.', factKeys: ['headline'] }];
  };
  const session = new FakeSession(FORM);
  const run = await runPrefillRehearsal(input({ draftAnswers }), async () => session);

  assert.deepEqual(sent, [['Why do you want to work at Acme?', 'Describe a system you designed']], 'facts fill name/email; visa and phone are never sent');
  const why = run.fields[2];
  assert.equal(why.draftedByAi, true);
  assert.equal(why.verified, true);
  assert.deepEqual(why.source, { type: 'AI_DRAFT', factKeys: ['headline'] });
  assert.match(why.reason, /AI draft from your facts \(headline\)/);
  assert.equal(session.values.get('2'), 'I build payment systems, which is what Acme does.');

  // The drafter skipped question 2 (no grounding): it stays unfilled, never guessed.
  assert.equal(run.fields[4].draftedByAi, false);
  assert.equal(run.fields[4].filled, false);
  assert.equal(run.fields[3].status, 'NEEDS_USER_INPUT', 'sensitive question untouched');
  assert.equal(run.fields[0].draftedByAi, false);

  assert.equal(run.status, 'NEEDS_USER_INPUT', 'the visa question is still open');
  assert.match(run.reason, /1 answer\(s\) were drafted by AI/);
  assert.equal(summarizeForAudit(run).fields[2].draftedByAi, true);
  assert.ok(!JSON.stringify(summarizeForAudit(run)).includes('payment systems'), 'audit summary carries no answer text');
});

test('drafts without cited facts, unknown indexes and empty text are dropped', async () => {
  const draftAnswers: AnswerDrafter = async () => [
    { index: 0, text: 'Unsupported claim', factKeys: [] },
    { index: 7, text: 'Out of range', factKeys: ['headline'] },
    { index: 1, text: '   ', factKeys: ['headline'] },
  ];
  const run = await runPrefillRehearsal(input({ draftAnswers }), async () => new FakeSession(FORM));
  assert.equal(run.fields.filter((item) => item.draftedByAi).length, 0);
  assert.equal(run.fields[2].status, 'NEEDS_USER_INPUT');
});

test('a failing drafter leaves the rules-only plan and the run still finishes', async () => {
  const draftAnswers: AnswerDrafter = async () => { throw new Error('model down'); };
  const run = await runPrefillRehearsal(input({ draftAnswers }), async () => new FakeSession(FORM));
  assert.equal(run.status, 'NEEDS_USER_INPUT');
  assert.equal(run.fields[0].verified, true);
  assert.equal(run.fields[2].filled, false);
});

test('no drafter, no drafting', async () => {
  const run = await runPrefillRehearsal(input(), async () => new FakeSession(FORM));
  assert.equal(run.fields.some((item) => item.draftedByAi), false);
  assert.doesNotMatch(run.reason, /drafted by AI/);
});

test('autopilot submit refuses a form that holds an AI draft, even with every gate open', async () => {
  const flags: AutopilotFlags = { reuseAnswers: true, sensitiveDefaults: true, submit: true, submitAdapters: new Set<PrefillAdapterId>(['lever-rehearsal']) };
  const form = [field('0', 'Full name', { required: true }), field('1', 'Why do you want to work at Acme?', { kind: 'textarea', required: true })];
  const draftAnswers: AnswerDrafter = async () => [{ index: 0, text: 'Grounded answer.', factKeys: ['headline'] }];
  const session = new FakeSession(form);
  const run = await runPrefillRehearsal(input({
    draftAnswers, flags, mode: 'SUBMIT',
    submitConsent: { userId: 'u1', sessionId: 's1', scope: SUBMIT_CONSENT_SCOPE, consentedAt: now() },
  }), async () => session);
  assert.equal(session.submits, 0);
  assert.equal(run.submitted, false);
  assert.equal(run.status, 'NEEDS_USER_INPUT');
  assert.match(run.reason, /drafted by AI and need your review/);
});

// ---- Per-job drafter (composition): consent gate, grounding, provenance --------------------------------------------

import { createOpenQuestionDrafter, type OpenQuestionDrafterDeps } from '../packages/composition/src/open-question-drafter.ts';
import { DailyCallBudget, type ScreeningResult } from '../packages/generation/src/text-generation.ts';
import type { SaveMaterialInput } from '../packages/persistence/src/api-persistence.ts';

function drafterDeps(overrides: Partial<OpenQuestionDrafterDeps> = {}) {
  const saved: SaveMaterialInput[] = [];
  const seen: { questions?: string[]; evidence?: string[] } = {};
  const deps: OpenQuestionDrafterDeps = {
    config: { generator: { model: 'fake', generate: async () => { throw new Error('unused'); } }, budget: new DailyCallBudget(10), timeoutMs: 1000 },
    candidateProfiles: {
      assertCanGenerate: async () => ({ id: 'consent-1' }),
      getSessionFacts: async () => [
        { id: 'f1', key: 'years experience', value: '6', verified: true },
        { id: 'f2', key: 'unconfirmed claim', value: 'CTO', verified: false },
      ],
    },
    sessions: { getSession: async () => ({ job: { title: 'Backend Engineer', company: 'Acme', description: 'Payments' } }) },
    resumes: { get: async () => null },
    persistence: { saveMaterial: async (item) => { saved.push(item); return 'm1'; } },
    generate: async (_config, _job, questions, evidence): Promise<ScreeningResult> => {
      seen.questions = questions; seen.evidence = evidence.map((fact) => fact.key);
      return {
        answers: [
          { question: questions[0], status: 'DRAFTED', answer: 'Six years building payment APIs.', reason: 'From: years experience.', factIds: ['f1'] },
          { question: questions[1], status: 'NEEDS_USER_INPUT', answer: null, reason: 'Not supported.', factIds: [] },
        ],
        content: 'Q: …', claims: [], warnings: ['AI-written draft'], generator: { kind: 'MODEL' } as ScreeningResult['generator'],
      };
    },
    ...overrides,
  };
  return { deps, saved, seen };
}
const task = { sessionId: 's1', userId: 'u1', tenantId: 't1', profile: { profileId: 'p1', version: 3 } };

test('without generation consent for screening answers there is no drafter', async () => {
  const { deps } = drafterDeps({ candidateProfiles: { ...drafterDeps().deps.candidateProfiles, assertCanGenerate: async () => { throw new Error('CONSENT_REQUIRED'); } } });
  assert.equal(await createOpenQuestionDrafter(deps, task), undefined);
});

test('the drafter uses confirmed facts only, maps cited ids to fact names, and saves a reviewable material with provenance', async () => {
  const { deps, saved, seen } = drafterDeps();
  const drafter = await createOpenQuestionDrafter(deps, task);
  assert.ok(drafter);
  const drafts = await drafter(['Why Acme?', 'Describe your biggest failure']);
  assert.deepEqual(seen.evidence, ['years experience'], 'unconfirmed facts never reach the model');
  assert.deepEqual(drafts, [{ index: 0, text: 'Six years building payment APIs.', factKeys: ['years experience'] }]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].type, 'SCREENING_ANSWERS');
  assert.deepEqual(saved[0].provenance, { profileId: 'p1', profileVersion: 3, generationConsentId: 'consent-1', sourceFactIds: ['f1'], sourceCvDocumentId: null });
});

test('a refused save (generation limit reached) fills nothing', async () => {
  const { deps } = drafterDeps({ persistence: { saveMaterial: async () => { throw new Error('BUDGET_EXHAUSTED'); } } });
  const drafter = await createOpenQuestionDrafter(deps, task);
  await assert.rejects(drafter!(['Why Acme?', 'Other']));
  // runPrefillRehearsal treats a throwing drafter as "no drafts" (tested above).
});

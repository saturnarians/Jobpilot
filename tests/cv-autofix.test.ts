import test from 'node:test';
import assert from 'node:assert/strict';
import { addsNothing, rulesFix, targetAt, withText } from '../packages/ats-cv-check/src/autofix.ts';
import { AutoFixError, AutoFixService } from '../packages/ats-cv-check/src/autofix-service.ts';
import { DailyCallBudget, type GeneratorConfig } from '../packages/generation/src/text-generation.ts';
import type { Resume } from '../packages/resume/src/resume.ts';
import { ResumeConflictError, type StoredResume } from '../packages/resume/src/resume-service.ts';

test('a rewrite adds nothing: only the original\'s words and the user\'s answer, a stronger opening verb, every number kept', () => {
  const allowed: Array<[string, string, string]> = [
    ['Responsible for payout workers', '', 'Ran payout workers'],
    ['I worked on the billing service and helped the team with Kubernetes', '', 'Worked on the billing service and Kubernetes'],
    ['Built settlement APIs', 'handling 2M transfers a month', 'Built settlement APIs handling 2M transfers a month'],
    ['Responsible for payout workers', '', 'Managed payout workers'],
    ['Worked on checkout latency', 'reduced it by 30%', 'Reduced checkout latency by 30%'],
    ['I moved the database without downtime', '', 'Migrated the database without downtime'],
    ['Cut failed payouts by 40% after rewriting the retry logic', '', 'Rewrote the retry logic, cutting failed payouts by 40%'],
  ];
  const refused: Array<[string, string, string, string]> = [
    ['Responsible for payout workers', '', 'Led a team of 5 running payout workers', 'a team size'],
    ['Built settlement APIs', '', 'Built settlement APIs handling 2M transfers a month', 'a number nobody gave'],
    ['Cut failed payouts by 40%', '', 'Cut failed payouts by 50%', 'a changed number'],
    ['Cut failed payouts by 40%', '', 'Cut failed payouts', 'a lost number'],
    ['I worked on the billing service', '', 'Architected the billing service in Rust', 'a new tool'],
    ['Built a dashboard', '', 'Built an award-winning dashboard', 'a new adjective'],
    ['Built a dashboard', '', '', 'nothing'],
    ['Worked on checkout latency', '', 'Reduced checkout latency', 'a result nobody gave'],
    ['Worked on payouts', '', 'Doubled payouts', 'a number as a verb'],
    ['Helped with the billing team', '', 'Led the billing team', 'leading, when they helped'],
    ['Helped with the billing service', '', 'Managed the billing service', 'managing, when they helped'],
    ['Moved the database without downtime', '', 'Moved the database with downtime', 'a lost "without"'],
    ['Moved the database', 'no downtime', 'Moved the database with downtime', 'a lost "no" from the answer'],
  ];
  for (const [original, answer, proposed] of allowed) assert.ok(addsNothing(original, answer, proposed), proposed);
  for (const [original, answer, proposed, why] of refused) assert.equal(addsNothing(original, answer, proposed), false, why);
});

test('the rules-only fix: no "I" at the start, no filler, the user\'s detail added', () => {
  assert.equal(rulesFix('I built a dashboard for 3 teams.'), 'Built a dashboard for 3 teams');
  assert.equal(rulesFix('We have shipped 4 releases'), 'Shipped 4 releases');
  assert.equal(rulesFix('Hard-working engineer who built APIs'), 'Engineer who built APIs');
  assert.equal(rulesFix('Built settlement APIs.', 'handling 2M transfers a month.'), 'Built settlement APIs, handling 2M transfers a month');
});

const RESUME: Resume = {
  basics: { name: 'Ada', summary: 'Objective: backend engineer.' },
  work: [{ name: 'Paystack', position: 'Engineer', startDate: '2022-01', highlights: ['Responsible for payout workers', 'Built settlement APIs'] }],
  projects: [{ name: 'Side', highlights: ['I made a bot'] }],
};

test('paths: a point or the summary can be fixed; other fields cannot', () => {
  assert.deepEqual(targetAt(RESUME, 'work.0.highlights.1'), { path: 'work.0.highlights.1', kind: 'POINT', text: 'Built settlement APIs' });
  assert.equal(targetAt(RESUME, 'projects.0.highlights.0')?.text, 'I made a bot');
  assert.equal(targetAt(RESUME, 'basics.summary')?.kind, 'SUMMARY');
  for (const path of ['basics.email', 'work.0', 'work.9.highlights.0', 'work.0.highlights.9', 'skills', '__proto__.x']) assert.equal(targetAt(RESUME, path), null, path);
  const next = withText(RESUME, 'work.0.highlights.0', 'Ran payout workers');
  assert.equal(next.work![0]!.highlights![0], 'Ran payout workers');
  assert.equal(RESUME.work![0]!.highlights![0], 'Responsible for payout workers', 'the original is not changed');
});

function service(options: { aiAllowed?: boolean; reply?: string | null; calls?: number } = {}) {
  let stored: StoredResume = { resume: structuredClone(RESUME), version: 3, updatedAt: '2026-12-28T00:00:00Z' };
  const prompts: string[] = [];
  const generation: GeneratorConfig | null = options.reply === null ? null : {
    budget: new DailyCallBudget(options.calls ?? 10), timeoutMs: 5_000,
    generator: { model: 'stand-in', generate: async (request) => { prompts.push(request.userContent); return { text: JSON.stringify({ text: options.reply ?? 'Ran payout workers' }), model: 'stand-in', inputTokens: null, outputTokens: null }; } },
  };
  const autofix = new AutoFixService({
    resumes: { get: async () => stored, put: async (_user, _tenant, resume, expected) => {
      if (expected !== stored.version) throw new Error('version');
      stored = { resume: resume as Resume, version: stored.version + 1, updatedAt: 'now' }; return stored;
    } },
    candidateProfiles: { getGenerationPreference: async () => ({ enabled: options.aiAllowed ?? true, maxMaterialsPerJob: 3 }) } as never,
    generation, now: () => new Date('2026-12-28T00:00:00Z'),
  });
  return { autofix, prompts, stored: () => stored };
}

test('AutoFix with AI: a faithful rewrite is proposed; one that invents is dropped for the rules fix, and says why', async () => {
  const good = service();
  const proposal = await good.autofix.propose('u', 't', { path: 'work.0.highlights.0' });
  assert.deepEqual([proposal.method, proposal.proposed, proposal.note], ['AI', 'Ran payout workers', null]);
  assert.ok(proposal.before.some((issue) => /Responsible for/.test(issue.fix)));
  assert.ok(!proposal.after.some((issue) => /Responsible for/.test(issue.fix)), 'the weak opening is gone');
  assert.match(good.prompts[0]!, /<original>Responsible for payout workers<\/original>/);
  assert.doesNotMatch(good.prompts[0]!, /Paystack|Ada/, 'a point is sent alone, without the rest of the CV');

  const inventing = service({ reply: 'Led a team of 5 running payout workers' });
  const dropped = await inventing.autofix.propose('u', 't', { path: 'work.0.highlights.0' });
  assert.equal(dropped.method, 'RULES');
  assert.match(dropped.note ?? '', /added something your CV does not say/);
  assert.equal(dropped.proposed, 'Responsible for payout workers', 'the rules fix keeps the words');

  const withAnswer = service({ reply: 'Built settlement APIs handling 2M transfers a month' });
  assert.equal((await withAnswer.autofix.propose('u', 't', { path: 'work.0.highlights.1', answer: 'handling 2M transfers a month' })).method, 'AI', 'the user gave the number');
  assert.equal((await withAnswer.autofix.propose('u', 't', { path: 'work.0.highlights.1' })).method, 'RULES', 'without it, the same number is an invention');
});

test('AutoFix without AI: AI drafting off, no model, or out of AI calls all give the rules fix, saying why', async () => {
  assert.match((await service({ aiAllowed: false }).autofix.propose('u', 't', { path: 'projects.0.highlights.0' })).note ?? '', /AI drafting is off/);
  const noModel = await service({ reply: null }).autofix.propose('u', 't', { path: 'projects.0.highlights.0' });
  assert.deepEqual([noModel.method, noModel.proposed], ['RULES', 'Made a bot']);
  assert.match(noModel.note ?? '', /No AI model/);
  const out = service({ calls: 0 });
  assert.match((await out.autofix.propose('u', 't', { path: 'work.0.highlights.0' })).note ?? '', /Out of AI calls/);
});

test('apply saves only what the user accepted, only over the text they saw, and returns the new score', async () => {
  const { autofix, stored } = service();
  const proposal = await autofix.propose('u', 't', { path: 'work.0.highlights.0' });
  const saved = await autofix.apply('u', 't', { path: proposal.path, original: proposal.original, text: 'Ran payout workers for 3 countries', version: proposal.version });
  assert.equal(stored().resume.work![0]!.highlights![0], 'Ran payout workers for 3 countries', 'the user\'s own edit of the proposal is what is saved');
  assert.equal(saved.version, 4);
  assert.equal(typeof saved.check.score, 'number');
  await assert.rejects(autofix.apply('u', 't', { path: proposal.path, original: proposal.original, text: 'x', version: proposal.version }),
    (error: AutoFixError) => error.code === 'CONFLICT', 'the resume changed since');
  await assert.rejects(autofix.apply('u', 't', { path: 'basics.email', original: '', text: 'x', version: 4 }), (error: AutoFixError) => error.code === 'NOT_FIXABLE');
  await assert.rejects(autofix.apply('u', 't', { path: proposal.path, original: 'Ran payout workers for 3 countries', text: '  ', version: 4 }), (error: AutoFixError) => error.code === 'VALIDATION');
  await assert.rejects(autofix.propose('u', 't', { path: 'work.0.highlights.0', answer: 'x'.repeat(201) }), (error: AutoFixError) => error.code === 'VALIDATION');
});

test('the summary: rewritten only from words in the CV and the answer', async () => {
  const { autofix } = service({ reply: 'Backend engineer at Paystack building settlement APIs and payout workers.' });
  const summary = await autofix.propose('u', 't', { path: 'basics.summary' });
  assert.equal(summary.method, 'AI', 'every word is in the CV');
  const inventing = service({ reply: 'Award-winning backend engineer with 10 years at Google.' });
  assert.equal((await inventing.autofix.propose('u', 't', { path: 'basics.summary' })).method, 'RULES');
});

test('an edit saved elsewhere at the same moment is a conflict the page can explain, not a server error', async () => {
  const autofix = new AutoFixService({
    resumes: { get: async () => ({ resume: RESUME, version: 3, updatedAt: 'now' }), put: async () => { throw new ResumeConflictError(4); } },
    candidateProfiles: { getGenerationPreference: async () => ({ enabled: false, maxMaterialsPerJob: 3 }) } as never, generation: null,
  });
  await assert.rejects(autofix.apply('u', 't', { path: 'work.0.highlights.0', original: 'Responsible for payout workers', text: 'Ran payout workers', version: 3 }),
    (error: AutoFixError) => error.code === 'CONFLICT');
});

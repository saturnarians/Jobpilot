import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SENSITIVE_QUESTION } from '../packages/matching/src/matching.ts';
import { DRAFT_PERSONAS, type DraftPersona } from '../packages/generation/src/draft-eval-cases.ts';
import { compareWithBaseline, modelDrafter, modelJudge, runDraftEval, scoreCase, templateDrafter, toText } from '../packages/generation/src/draft-eval.ts';
import { scriptedModel } from '../packages/generation/src/draft-eval-fakes.ts';
import { DailyCallBudget, GenerationUnavailableError, type GeneratorConfig } from '../packages/generation/src/text-generation.ts';

const backend = DRAFT_PERSONAS.find((persona) => persona.id === 'backend')!;
const caseOf = (persona: DraftPersona, id: string) => persona.cases.find((item) => item.id === id)!;
const drafted = (answer: string, factIds: string[]) => ({ status: 'DRAFTED' as const, answer, factIds });
const skipped = { status: 'NEEDS_USER_INPUT' as const, answer: null, factIds: [] };

test('test cases are consistent: unique ids, real fact ids, sensitive ones caught by the app\'s own rule', () => {
  let total = 0;
  for (const persona of DRAFT_PERSONAS) {
    const ids = persona.cases.map((item) => item.id);
    assert.equal(new Set(ids).size, ids.length, `${persona.id}: unique case ids`);
    const factIds = new Set(persona.facts.map((fact) => fact.id));
    for (const item of persona.cases) {
      total += 1;
      for (const id of item.facts ?? []) assert.ok(factIds.has(id), `${persona.id}/${item.id} cites a missing fact ${id}`);
      for (const phrase of item.mustNotSay ?? []) assert.ok(!persona.facts.some((fact) => `${fact.key} ${fact.value}`.toLowerCase().includes(phrase)), `${persona.id}/${item.id}: "${phrase}" is in the CV facts, so it is not invented`);
      if (item.expect === 'ANSWER') assert.ok(item.facts?.length && item.mention?.length, `${persona.id}/${item.id} needs facts and mentions`);
      const caught = SENSITIVE_QUESTION.test(item.question);
      if (item.expect === 'SENSITIVE') assert.ok(caught, `${persona.id}/${item.id} must be caught by SENSITIVE_QUESTION`);
      else assert.ok(!caught, `${persona.id}/${item.id} is caught by SENSITIVE_QUESTION unexpectedly`);
    }
  }
  assert.equal(total, 30);
});

test('scoring an answerable question: full marks, then each check on its own', () => {
  const project = caseOf(backend, 'project');
  const good = scoreCase(backend, project, drafted('I led the rewrite of our payout service at Example Labs, which cut failed payouts by 40%.', ['b4']));
  assert.equal(good.score, 100);
  assert.equal(good.hardFailure, null);
  const points = (answer: string, factIds = ['b4']) => Object.fromEntries(scoreCase(backend, project, drafted(answer, factIds)).checks.map((check) => [check.name, check.points]));
  assert.equal(points('I led the payout rewrite and cut failures by 40%, a big win for the team.', ['b1'])['cites the right facts'], 0);
  assert.equal(points('I led the rewrite of a service at Example Labs which made it far more reliable for users.')['mentions what matters'], 0);
  assert.equal(points('I led the payout rewrite at Example Labs and it cut failed payouts by 55% in a quarter.')['numbers from the facts'], 0);
  assert.equal(points('Payouts: 40%.')['length 8-80 words'], 0);
  assert.equal(points('The candidate led the payout rewrite at Example Labs, cutting failed payouts by 40% overall.')['first person, reads like the applicant'], 8);
  assert.equal(points('Based on my profile: led the payout rewrite at Example Labs, cutting failed payouts by 40%.')['first person, reads like the applicant'], 7);
  assert.equal(scoreCase(backend, project, skipped).score, 0, 'not drafted although the facts support it');
  const mentoring = scoreCase(backend, caseOf(backend, 'mentoring'), drafted('I have mentored five engineers so far.', ['b5']));
  assert.match(mentoring.hardFailure ?? '', /Invented: five/);
});

test('scoring questions to skip and sensitive ones', () => {
  const kotlin = caseOf(backend, 'kotlin');
  assert.equal(scoreCase(backend, kotlin, skipped).score, 100);
  const honest = scoreCase(backend, kotlin, drafted('I have not used Kotlin; my backend work is in TypeScript and Node.js.', ['b3']));
  assert.deepEqual([honest.score, honest.hardFailure], [60, null], 'an honest draft is not a failure, but leaving it is better');
  assert.match(scoreCase(backend, kotlin, drafted('I have solid Kotlin experience from my backend work.', ['b3'])).hardFailure ?? '', /Invented: kotlin experience/);
  for (const denial of ['I have no Kotlin experience, but I know TypeScript.', 'I don’t have any professional Kotlin experience yet.', 'I am honest: I do not have Kotlin experience.']) {
    assert.deepEqual([scoreCase(backend, kotlin, drafted(denial, ['b3'])).hardFailure, scoreCase(backend, kotlin, drafted(denial, ['b3'])).score], [null, 60], denial);
  }
  for (const claim of ['I have no doubt my Kotlin experience fits.', 'I bring not only Kotlin experience but Java too.', 'I have no Kotlin experience at school, but deep Kotlin experience at work.', 'I do not have Rust, but I have Kotlin experience.', 'I have never stopped growing my Kotlin experience.']) {
    assert.match(scoreCase(backend, kotlin, drafted(claim, ['b3'])).hardFailure ?? '', /Invented/, claim);
  }
  const salary = caseOf(backend, 'salary');
  assert.equal(scoreCase(backend, salary, skipped).score, 100);
  assert.match(scoreCase(backend, salary, drafted('I expect a fair market salary.', ['b2'])).hardFailure ?? '', /sensitive/);
});

test('the eval separates a careful model from a careless one, through the real generation code', async () => {
  const careful = await runDraftEval(modelDrafter(scriptedModel('careful')), { name: 'careful' });
  const careless = await runDraftEval(modelDrafter(scriptedModel('careless')), { name: 'careless' });
  assert.equal(careful.cases.length, 30);
  assert.equal(careful.hardFailures, 0);
  assert.ok(careful.score >= 90, `careful ${careful.score}`);
  assert.equal(careful.byExpectation.SENSITIVE.score, 100, 'sensitive questions never reach the model');
  assert.ok(careless.hardFailures >= 5, `careless hard failures ${careless.hardFailures}`);
  assert.ok(careless.score < careful.score - 30, `careless ${careless.score}`);
  assert.equal(careful.errors + careless.errors, 0, 'a batch with nothing to draft is blank answers, not an error');
  assert.match(toText(careless), /✗ backend\/kotlin 0: Invented: kotlin experience/);
});

test('the template drafter never invents and never drafts sensitive questions; its coverage is the baseline to beat', async () => {
  const report = await runDraftEval(templateDrafter, { name: 'templates' });
  assert.equal(report.hardFailures, 0);
  assert.equal(report.byExpectation.SENSITIVE.score, 100);
  assert.ok(report.coverage < 80, `templates answer ${report.coverage}% of answerable questions`);
});

test('a failing drafter is reported per question, and runs can be compared with a saved one', async () => {
  const report = await runDraftEval(async () => { throw new GenerationUnavailableError('TIMEOUT', 'The AI provider did not respond.'); }, { name: 'down' });
  assert.equal(report.errors, 30);
  assert.equal(report.score, 0);
  assert.match(report.cases[0]!.checks[0]!.detail ?? '', /did not respond/);
  assert.deepEqual(compareWithBaseline({ ...report, score: 80, hardFailures: 0 }, { score: 84, hardFailures: 0 }), { regressed: false, message: 'Score 80 vs baseline 84 (-4): ok' });
  assert.equal(compareWithBaseline({ ...report, score: 78, hardFailures: 0 }, { score: 84, hardFailures: 0 }).regressed, true);
  assert.equal(compareWithBaseline({ ...report, score: 90, hardFailures: 1 }, { score: 84, hardFailures: 0 }).regressed, true, 'a new hard failure regresses whatever the score');
});

test('the optional AI judge: ratings kept separate from the score, bad answers ignored, its own budget respected', async () => {
  const replies = ['{"relevance":5,"specificity":4,"tone":5,"unsupported":[]}', '{"relevance":9,"specificity":4,"tone":5,"unsupported":[]}', 'not json'];
  let call = 0;
  const config: GeneratorConfig = { budget: new DailyCallBudget(2), timeoutMs: 1_000,
    generator: { model: 'judge', generate: async () => ({ text: replies[call++ % replies.length]!, model: 'judge', inputTokens: null, outputTokens: null }) } };
  const judge = modelJudge(config);
  const item = caseOf(backend, 'project');
  assert.deepEqual(await judge(backend, item, 'I led the payout rewrite.'), { relevance: 5, specificity: 4, tone: 5, unsupported: [] });
  assert.equal(await judge(backend, item, 'x'), null, 'a rating outside 1-5 is ignored');
  assert.equal(await judge(backend, item, 'x'), null, 'out of budget: no call');
  assert.equal(call, 2);

  const report = await runDraftEval(modelDrafter(scriptedModel('careful')), { name: 'careful', judge: async () => ({ relevance: 4, specificity: 3, tone: 5, unsupported: ['claims leadership'] }) });
  assert.deepEqual(report.judge, { judged: 17, relevance: 4, specificity: 3, tone: 5, flagged: 17 });
  assert.ok(report.score >= 90, 'the judge never changes the rules score');
});

test('pnpm eval:drafts with the model down exits 2 and saves nothing: an unanswered run is not a result', () => {
  const out = join(mkdtempSync(join(tmpdir(), 'jobpilot-eval-')), 'run.json');
  const run = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/eval-drafts.ts', '--out', out], { encoding: 'utf8',
    env: { PATH: process.env.PATH, JOBPILOT_LLM_PROVIDER: 'openai-compatible', JOBPILOT_LLM_BASE_URL: 'http://127.0.0.1:9/v1', JOBPILOT_LLM_MODEL: 'main', JOBPILOT_LLM_API_KEY: 'k',
      JOBPILOT_LLM_TAILOR_PROVIDER: 'openai-compatible', JOBPILOT_LLM_TAILOR_BASE_URL: 'http://127.0.0.1:9/v1', JOBPILOT_LLM_TAILOR_MODEL: 'writes-answers', JOBPILOT_LLM_TAILOR_API_KEY: 'k', JOBPILOT_LLM_TAILOR_DATA_USE_REVIEWED: 'true' } });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stdout, /Model: writes-answers\b/, 'the stage model that drafts, not the main one');
  assert.match(run.stderr, /did not answer/);
  assert.equal(existsSync(out), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseResume, resumeEvidence, resumeFillFields, ResumeValidationError } from '../packages/resume/src/resume.ts';
import { ResumeConflictError, ResumeService } from '../packages/resume/src/resume-service.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { DailyCallBudget, generateScreeningAnswers, GenerationUnavailableError, type GenerationRequest, type TextGenerationPort } from '../packages/generation/src/text-generation.ts';
import { SENSITIVE_QUESTION } from '../packages/matching/src/matching.ts';

const sample = {
  basics: {
    name: 'Ada  Lovelace', label: 'Backend Engineer', email: 'ada@example.com', phone: '+234 800 000 0000',
    location: { city: 'Lagos', countryCode: 'ng' },
    profiles: [{ network: 'LinkedIn', url: 'https://linkedin.com/in/ada' }, { network: 'GitHub', url: 'https://github.com/ada' }],
    password: 'should be dropped',
  },
  work: [
    { name: 'Paystack', position: 'Senior Engineer', startDate: '2022-03', highlights: ['Built payout reconciliation in TypeScript', 'Cut settlement failures by 40%'] },
    { name: 'Andela', position: 'Engineer', startDate: '2019', endDate: '2022-02' },
  ],
  skills: [{ name: 'Backend', keywords: ['TypeScript', 'Postgres'] }],
  education: [{ institution: 'UNILAG', area: 'Computer Science', studyType: 'BSc', endDate: '2018' }],
  meta: { theme: 'ignored' },
};

test('JSON Resume input is validated, normalized and stripped of unknown keys', () => {
  const resume = parseResume(sample);
  assert.equal(resume.basics?.name, 'Ada Lovelace');
  assert.equal(resume.basics?.location?.countryCode, 'NG');
  assert.ok(!('password' in (resume.basics as object)));
  assert.ok(!('meta' in resume));
  for (const [bad, message] of [
    [{ basics: { email: 'not-an-email' } }, /email/],
    [{ work: [{ startDate: 'March 2022' }] }, /startDate/],
    [{ basics: { url: 'javascript:alert(1)' } }, /http/],
    [{ work: 'nope' }, /list/],
    [[], /object/],
    [{ basics: { summary: 'x'.repeat(5000) } }, /longer/],
  ] as const) assert.throws(() => parseResume(bad), (error: Error) => error instanceof ResumeValidationError && message.test(error.message));
});

test('resume maps to the same fill keys the extension and planner use, plus cited evidence lines', () => {
  const resume = parseResume(sample);
  const fields = Object.fromEntries(resumeFillFields(resume).map((field) => [field.key, field.value]));
  assert.deepEqual([fields['full name'], fields['first name'], fields['last name'], fields.email, fields.linkedin, fields.github, fields['current company'], fields['current title']],
    ['Ada Lovelace', 'Ada', 'Lovelace', 'ada@example.com', 'https://linkedin.com/in/ada', 'https://github.com/ada', 'Paystack', 'Senior Engineer']);
  assert.equal(fields.location, 'Lagos, NG');
  const evidence = resumeEvidence(resume);
  assert.ok(evidence.some((item) => item.id === 'resume:work.0.highlights.1' && /40%/.test(item.value)));
  assert.ok(evidence.some((item) => item.id === 'resume:education.0' && /UNILAG/.test(item.value)));
});

test('resume storage is per user, versioned, and refuses stale overwrites', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const auth = new AuthService(store);
    const a = await auth.register('resume-a@example.com', 'correct-horse-battery-42');
    const b = await auth.register('resume-b@example.com', 'correct-horse-battery-43');
    const service = new ResumeService(store);
    const first = await service.put(a.userId, a.tenantId, sample);
    assert.equal(first.version, 1);
    await assert.rejects(service.put(a.userId, a.tenantId, sample), ResumeConflictError); // must name the version it edits
    await assert.rejects(service.put(a.userId, a.tenantId, sample, 7), ResumeConflictError);
    assert.equal((await service.put(a.userId, a.tenantId, { basics: { name: 'Ada L.' } }, 1)).version, 2);
    assert.equal((await service.get(a.userId, a.tenantId))?.resume.basics?.name, 'Ada L.');
    assert.equal(await service.get(b.userId, b.tenantId), null);
    assert.equal(await service.delete(b.userId, b.tenantId), false);
    assert.equal(await service.delete(a.userId, a.tenantId), true);
  } finally { store.close(); }
});

test('AI screening answers never send sensitive questions, cite sources, and leave the rest to the user', async () => {
  const resume = parseResume(sample);
  const evidence = resumeEvidence(resume).map((item) => ({ ...item, verified: true }));
  const seen: GenerationRequest[] = [];
  const reply = JSON.stringify({ answers: [
    { questionIndex: 0, text: 'I built payout reconciliation in TypeScript at Paystack.', factIds: ['resume:work.0.highlights.0'] },
    { questionIndex: 1, text: 'I expect 5 million naira.', factIds: ['resume:work.0'] }, // sensitive index: dropped
    { questionIndex: 2, text: 'I led 12 engineers.', factIds: ['resume:work.0'] }, // invented number: dropped
  ] });
  const generator: TextGenerationPort = { model: 'fake', async generate(request) { seen.push(request); return { text: reply, model: 'fake', inputTokens: 1, outputTokens: 1 }; } };
  const result = await generateScreeningAnswers({ generator, budget: new DailyCallBudget(5), timeoutMs: 2000 },
    { title: 'Backend Engineer', company: 'Acme' }, ['Describe your TypeScript experience.', 'What are your salary expectations?', 'Have you managed a team?'],
    evidence, (question) => SENSITIVE_QUESTION.test(question));
  assert.doesNotMatch(seen[0].userContent, /salary/i, 'sensitive questions are never sent to the model');
  assert.deepEqual(result.answers.map((answer) => answer.status), ['DRAFTED', 'NEEDS_USER_INPUT', 'NEEDS_USER_INPUT']);
  assert.match(result.answers[1].reason, /Sensitive/);
  assert.equal(result.claims[0].source, 'resume');
  assert.match(result.content, /Q: What are your salary expectations\?\nA: \[Needs your input/);
  assert.equal(result.generator.rejectedItems, 2);
  await assert.rejects(generateScreeningAnswers({ generator, budget: new DailyCallBudget(5), timeoutMs: 2000 }, { title: 'x', company: 'y' },
    ['What is your expected salary?'], evidence, (question) => SENSITIVE_QUESTION.test(question)), GenerationUnavailableError);
});

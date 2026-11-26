import test from 'node:test';
import assert from 'node:assert/strict';
import { assessRequirements, draftApplicationMaterials, scoreJob } from '../packages/matching/src/matching.ts';

test('matching is explainable and only uses explicit profile facts and preferences', () => {
  const job = { id: 'job-1', title: 'Frontend Engineer', company: 'Example', location: 'Remote', workMode: 'REMOTE' as const, description: 'React TypeScript accessibility Kubernetes' };
  const result = scoreJob(job, [{ key: 'skills', value: 'React TypeScript' }], { keywords: ['React', 'TypeScript', 'Kubernetes'], preferredWorkModes: ['REMOTE'] });
  assert.equal(result.band, 'POSSIBLE');
  assert.equal(result.score, 65);
  assert.deepEqual(result.matchedTerms, ['react', 'typescript']);
  assert.deepEqual(result.missingTerms, ['kubernetes']);
  assert.ok(result.reasons.length > 0);
});

test('draft materials carry fact provenance and never invent experience when profile facts are absent', () => {
  const empty = draftApplicationMaterials({ id: 'j', title: 'Engineer', company: 'Co' }, []);
  assert.match(empty.coverLetter, /add relevant evidence/);
  assert.ok(empty.warnings.some((warning) => warning.includes('avoids inventing')));
  const draft = draftApplicationMaterials({ id: 'j', title: 'Engineer', company: 'Co' }, [{ key: 'experience', value: 'Built a TypeScript dashboard', source: 'user_provided', verified: false }]);
  assert.equal(draft.claims[0].source, 'user_provided');
  assert.ok(draft.warnings.some((warning) => warning.includes('unverified')));
  assert.equal(draft.status, 'NEEDS_USER_REVIEW');
});

test('requirement evidence comes only from the user answer; overlap is a suggestion', () => {
  const requirements = ['Comfortable using Excel and mobile data collection tools', 'Strong attention to detail', 'Available to travel'];
  const facts = [
    { id: 'f-excel', key: 'skills', value: 'Excel, KoboToolbox', verified: 0 },
    { id: 'f-survey', key: 'experience', value: '2 years field survey work', verified: 1 },
  ];
  const fresh = assessRequirements(requirements, facts, []);
  assert.deepEqual(fresh.map((item) => item.state), ['NOT_EVIDENCED', 'NOT_EVIDENCED', 'NOT_EVIDENCED'], 'no answer never yields a match or a gap');
  assert.deepEqual(fresh[0].suggestedFactIds, ['f-excel']);
  assert.deepEqual(fresh[1].suggestedFactIds, [], 'generic words like "strong" do not suggest facts');

  const answered = assessRequirements(requirements, facts, [
    { index: 0, text: requirements[0], status: 'HAVE', factId: 'f-excel' },
    { index: 1, text: requirements[1], status: 'HAVE', factId: 'f-survey' },
    { index: 2, text: requirements[2], status: 'GAP', factId: null },
  ]);
  assert.deepEqual(answered.map((item) => item.state), ['NOT_EVIDENCED', 'VERIFIED_MATCH', 'CONFIRMED_GAP'], 'an unconfirmed linked fact is not yet evidence');
  assert.match(answered[0].reason, /not confirmed/);

  const stale = assessRequirements(['A different first line'], facts, [{ index: 0, text: requirements[0], status: 'GAP', factId: null }]);
  assert.equal(stale[0].state, 'NOT_EVIDENCED', 'an answer given for different text does not carry over');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { draftApplicationMaterials, scoreJob } from '../packages/matching/src/matching.ts';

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

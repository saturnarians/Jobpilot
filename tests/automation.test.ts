import test from 'node:test';
import assert from 'node:assert/strict';
import { applicationAdapters, reconcileSubmission, validatePreparationConsent } from '../packages/automation/src/adapter-registry.ts';

test('only user-guided adapter is enabled and automatic submission is unavailable', () => {
  const enabled = applicationAdapters.filter((adapter) => adapter.state !== 'DISABLED');
  assert.deepEqual(enabled.map((adapter) => adapter.id), ['manual-web']);
  assert.equal(applicationAdapters[0].state, 'USER_GUIDED_ONLY');
  assert.ok(applicationAdapters.every((adapter) => adapter.supportsSubmit === false));
});
test('prefill rehearsal adapters are registered disabled and cannot submit', async () => {
  const rehearsal = applicationAdapters.filter((adapter) => adapter.capabilities.includes('PREFILL_REHEARSAL'));
  // Every prefill adapter the server knows is in the safety registry, and nothing else.
  const { PREFILL_ADAPTERS } = await import('../packages/browser-prefill/src/prefill-rehearsal.ts');
  assert.deepEqual(rehearsal.map((adapter) => adapter.id).sort(), [...PREFILL_ADAPTERS].sort());
  assert.ok(rehearsal.every((adapter) => adapter.state === 'DISABLED' && adapter.supportsSubmit === false));
});
test('preparation consent is scoped, explicit, and expires', () => {
  const now = new Date().toISOString();
  assert.equal(validatePreparationConsent({ userId: 'u1', jobId: 'j1', consentedAt: now, scope: 'PREPARE_MATERIALS_AND_OPEN_EMPLOYER_SITE' }, 'u1', 'j1'), true);
  assert.equal(validatePreparationConsent({ userId: 'u1', jobId: 'j2', consentedAt: now, scope: 'PREPARE_MATERIALS_AND_OPEN_EMPLOYER_SITE' }, 'u1', 'j1'), false);
  assert.equal(validatePreparationConsent({ userId: 'u1', jobId: 'j1', consentedAt: '2020-01-01T00:00:00.000Z', scope: 'PREPARE_MATERIALS_AND_OPEN_EMPLOYER_SITE' }, 'u1', 'j1'), false);
});
test('uncertain submission outcome must remain unknown rather than trigger retry', () => {
  assert.equal(reconcileSubmission('UNKNOWN'), 'SUBMISSION_UNKNOWN');
  assert.equal(reconcileSubmission('CONFIRMED_SUBMITTED'), 'SUBMITTED');
  assert.equal(reconcileSubmission('CONFIRMED_NOT_SUBMITTED'), 'FAILED');
});

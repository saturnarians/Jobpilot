import test from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationError, ApplicationService } from '../packages/applications/src/application-service.ts';
import { canTransition, applicationStatuses, allowedTransitions } from '../packages/contracts/src/application.ts';

test('application starts as DRAFT and normalizes user input', () => {
  const service = new ApplicationService();
  const result = service.create({ userId: ' user-1 ', jobTitle: ' Frontend Engineer ', companyName: ' Example Ltd ' });
  assert.equal(result.status, 'DRAFT');
  assert.equal(result.userId, 'user-1');
  assert.equal(result.jobTitle, 'Frontend Engineer');
  assert.equal(result.companyName, 'Example Ltd');
  assert.ok(Number.isFinite(Date.parse(result.createdAt)));
});

test('idempotency key returns the same application for the same request', () => {
  const service = new ApplicationService();
  const input = { userId: 'u1', jobTitle: 'Engineer', companyName: 'Acme' };
  const first = service.create(input, 'request-123');
  const second = service.create(input, 'request-123');
  assert.equal(first.id, second.id);
  assert.equal(service.listForUser('u1').length, 1);
});

test('idempotency key cannot be reused for a different payload', () => {
  const service = new ApplicationService();
  service.create({ userId: 'u1', jobTitle: 'Engineer', companyName: 'Acme' }, 'same-key');
  assert.throws(
    () => service.create({ userId: 'u1', jobTitle: 'Designer', companyName: 'Acme' }, 'same-key'),
    (error: unknown) => error instanceof ApplicationError && error.code === 'IDEMPOTENCY_CONFLICT',
  );
});

test('invalid required fields are rejected', () => {
  const service = new ApplicationService();
  assert.throws(
    () => service.create({ userId: 'u1', jobTitle: '  ', companyName: 'Acme' }),
    (error: unknown) => error instanceof ApplicationError && error.code === 'VALIDATION',
  );
});

test('state machine allows valid transitions and rejects unsafe ones', () => {
  assert.equal(canTransition('DRAFT', 'READY'), true);
  assert.equal(canTransition('RUNNING', 'SUBMISSION_UNKNOWN'), true);
  assert.equal(canTransition('SUBMISSION_UNKNOWN', 'QUEUED'), false);
  assert.equal(canTransition('SUBMITTED', 'READY'), false);
  assert.equal(canTransition('CANCELLED', 'RUNNING'), false);
});

test('submission-unknown can be reconciled but not blindly retried', () => {
  const service = new ApplicationService();
  const app = service.create({ userId: 'u1', jobTitle: 'Engineer', companyName: 'Acme' });
  service.transition(app.id, 'u1', 'READY');
  service.transition(app.id, 'u1', 'QUEUED');
  service.transition(app.id, 'u1', 'RUNNING');
  service.transition(app.id, 'u1', 'SUBMISSION_UNKNOWN');
  assert.throws(() => service.transition(app.id, 'u1', 'QUEUED'), /not allowed/);
  assert.equal(service.transition(app.id, 'u1', 'NEEDS_REVIEW').status, 'NEEDS_REVIEW');
});

test('users cannot access another user application', () => {
  const service = new ApplicationService();
  const app = service.create({ userId: 'alice', jobTitle: 'Engineer', companyName: 'Acme' });
  assert.throws(() => service.getForUser(app.id, 'bob'), (error: unknown) =>
    error instanceof ApplicationError && error.code === 'NOT_FOUND');
  assert.equal(service.listForUser('bob').length, 0);
});

test('all application statuses have an explicit transition policy', () => {
  assert.equal(Object.keys(allowedTransitions).length, applicationStatuses.length);
});

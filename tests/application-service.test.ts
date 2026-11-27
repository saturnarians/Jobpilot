import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApplicationError, ApplicationService } from '../packages/applications/src/application-service.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { canTransition, applicationStatuses, allowedTransitions } from '../packages/contracts/src/application.ts';

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-application-service-'));
  const store = new SqliteStore(join(directory, 'test.sqlite'));
  const account = await new AuthService(store).register('person@example.com', 'correct-horse-battery-42');
  const service = new ApplicationService(store);
  return { directory, store, account, service, cleanup() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('application starts as DRAFT and normalizes user input', async () => {
  const ctx = await setup();
  try {
    const result = await ctx.service.create({ userId: ` ${ctx.account.userId} `, jobTitle: ' Frontend Engineer ', companyName: ' Example Ltd ' }, undefined, ctx.account.tenantId);
    assert.equal(result.status, 'DRAFT');
    assert.equal(result.userId, ctx.account.userId);
    assert.equal(result.jobTitle, 'Frontend Engineer');
    assert.equal(result.companyName, 'Example Ltd');
    assert.ok(Number.isFinite(Date.parse(result.createdAt)));
  } finally { ctx.cleanup(); }
});

test('idempotency key returns the same application for the same request', async () => {
  const ctx = await setup();
  try {
    const input = { userId: ctx.account.userId, jobTitle: 'Engineer', companyName: 'Acme' };
    const first = await ctx.service.create(input, 'request-123', ctx.account.tenantId);
    const second = await ctx.service.create(input, 'request-123', ctx.account.tenantId);
    assert.equal(first.id, second.id);
    assert.equal((await ctx.service.listForUser(ctx.account.userId, ctx.account.tenantId)).length, 1);
  } finally { ctx.cleanup(); }
});

test('idempotency key cannot be reused for a different payload', async () => {
  const ctx = await setup();
  try {
    await ctx.service.create({ userId: ctx.account.userId, jobTitle: 'Engineer', companyName: 'Acme' }, 'same-key', ctx.account.tenantId);
    await assert.rejects(
      () => ctx.service.create({ userId: ctx.account.userId, jobTitle: 'Designer', companyName: 'Acme' }, 'same-key', ctx.account.tenantId),
      (error: unknown) => error instanceof ApplicationError && error.code === 'IDEMPOTENCY_CONFLICT',
    );
  } finally { ctx.cleanup(); }
});

test('invalid required fields are rejected', async () => {
  const ctx = await setup();
  try {
    await assert.rejects(
      () => ctx.service.create({ userId: ctx.account.userId, jobTitle: '  ', companyName: 'Acme' }, undefined, ctx.account.tenantId),
      (error: unknown) => error instanceof ApplicationError && error.code === 'VALIDATION',
    );
  } finally { ctx.cleanup(); }
});

test('state machine allows valid transitions and rejects unsafe ones', () => {
  assert.equal(canTransition('DRAFT', 'READY'), true);
  assert.equal(canTransition('RUNNING', 'SUBMISSION_UNKNOWN'), true);
  assert.equal(canTransition('SUBMISSION_UNKNOWN', 'QUEUED'), false);
  assert.equal(canTransition('SUBMITTED', 'READY'), false);
  assert.equal(canTransition('CANCELLED', 'RUNNING'), false);
});

test('submission-unknown can be reconciled but not blindly retried', async () => {
  const ctx = await setup();
  try {
    const app = await ctx.service.create({ userId: ctx.account.userId, jobTitle: 'Engineer', companyName: 'Acme' }, undefined, ctx.account.tenantId);
    await ctx.service.transition(app.id, ctx.account.userId, 'READY', ctx.account.tenantId);
    await ctx.service.transition(app.id, ctx.account.userId, 'QUEUED', ctx.account.tenantId);
    await ctx.service.transition(app.id, ctx.account.userId, 'RUNNING', ctx.account.tenantId);
    await ctx.service.transition(app.id, ctx.account.userId, 'SUBMISSION_UNKNOWN', ctx.account.tenantId);
    await assert.rejects(() => ctx.service.transition(app.id, ctx.account.userId, 'QUEUED', ctx.account.tenantId), /not allowed/);
    assert.equal((await ctx.service.transition(app.id, ctx.account.userId, 'NEEDS_REVIEW', ctx.account.tenantId)).status, 'NEEDS_REVIEW');
  } finally { ctx.cleanup(); }
});

test('users and tenants cannot access another owner application', async () => {
  const ctx = await setup();
  try {
    const app = await ctx.service.create({ userId: ctx.account.userId, jobTitle: 'Engineer', companyName: 'Acme' }, undefined, ctx.account.tenantId);
    await assert.rejects(() => ctx.service.getForUser(app.id, 'other-user', ctx.account.tenantId), (error: unknown) =>
      error instanceof ApplicationError && error.code === 'NOT_FOUND');
    await assert.rejects(() => ctx.service.getForUser(app.id, ctx.account.userId, 'other-tenant'), (error: unknown) =>
      error instanceof ApplicationError && error.code === 'NOT_FOUND');
    assert.equal((await ctx.service.listForUser('other-user', ctx.account.tenantId)).length, 0);
  } finally { ctx.cleanup(); }
});

test('all application statuses have an explicit transition policy', () => {
  assert.equal(Object.keys(allowedTransitions).length, applicationStatuses.length);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { ApplicationService } from '../packages/applications/src/application-service.ts';
import { OutcomeError, OutcomeService } from '../packages/outcomes/src/outcome-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-outcomes-'));
  const store = new SqliteStore(join(directory, 'test.sqlite'));
  const auth = new AuthService(store);
  const first = await auth.register('outcome-first@example.com', 'correct-horse-battery-42');
  const second = await auth.register('outcome-second@example.com', 'correct-horse-battery-43');
  const applications = new ApplicationService(store);
  const app = await applications.create({ userId: first.userId, jobTitle: 'Engineer', companyName: 'Example Co' }, undefined, first.tenantId);
  const outcomes = new OutcomeService(store);
  return { directory, store, first, second, app, outcomes, cleanup() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

type OutcomeTestContext = Awaited<ReturnType<typeof setup>>;
const detection = (ctx: OutcomeTestContext, overrides: Record<string, unknown> = {}) => ({
  userId: ctx.first.userId, tenantId: ctx.first.tenantId, applicationId: ctx.app.id,
  provider: 'GMAIL' as const, providerMessageId: 'msg-1', classifierVersion: 'rules-v1',
  outcomeType: 'INTERVIEW_INVITATION' as const, confidence: 0.98,
  evidenceReceivedAt: '2026-10-20T10:00:00.000Z', ...overrides,
});

test('automatically records only high-confidence non-ambiguous outcomes', async () => {
  const ctx = await setup();
  try {
    assert.equal((await ctx.outcomes.detect(detection(ctx))).status, 'RECORDED');
    assert.equal((await ctx.outcomes.detect(detection(ctx, { providerMessageId: 'msg-2', confidence: 0.7 }))).status, 'SUGGESTED');
    assert.equal((await ctx.outcomes.detect(detection(ctx, { providerMessageId: 'msg-3', outcomeType: 'AMBIGUOUS', confidence: 0.99 }))).status, 'SUGGESTED');
  } finally { ctx.cleanup(); }
});

test('processing the same provider message twice is idempotent and conflicting detections fail loudly', async () => {
  const ctx = await setup();
  try {
    const first = await ctx.outcomes.detect(detection(ctx));
    const again = await ctx.outcomes.detect(detection(ctx));
    assert.equal(again.id, first.id);
    await assert.rejects(async () => ctx.outcomes.detect(detection(ctx, { outcomeType: 'REJECTION' })), (error: unknown) => error instanceof OutcomeError && error.code === 'IDEMPOTENCY_CONFLICT');
  } finally { ctx.cleanup(); }
});

test('outcome records are scoped to the owner and tenant', async () => {
  const ctx = await setup();
  try {
    await assert.rejects(async () => ctx.outcomes.detect(detection(ctx, { userId: ctx.second.userId, tenantId: ctx.second.tenantId })), (error: unknown) => error instanceof OutcomeError && error.code === 'NOT_FOUND');
    const created = await ctx.outcomes.detect(detection(ctx));
    assert.equal((await ctx.outcomes.listForUser(ctx.second.userId, ctx.second.tenantId)).length, 0);
    assert.equal((await ctx.outcomes.listForUser(ctx.first.userId, ctx.first.tenantId)).length, 1);
    await assert.rejects(async () => ctx.outcomes.correct(created.id, ctx.second.userId, ctx.second.tenantId, { outcomeType: 'REJECTION', reason: 'Wrong owner' }), (error: unknown) => error instanceof OutcomeError && error.code === 'NOT_FOUND');
  } finally { ctx.cleanup(); }
});

test('corrections relink only to owned applications and create audit events', async () => {
  const ctx = await setup();
  try {
    const secondApp = await new ApplicationService(ctx.store).create({ userId: ctx.first.userId, jobTitle: 'Designer', companyName: 'Other Co' }, undefined, ctx.first.tenantId);
    const created = await ctx.outcomes.detect(detection(ctx));
    const corrected = await ctx.outcomes.correct(created.id, ctx.first.userId, ctx.first.tenantId, {
      outcomeType: 'REJECTION', applicationId: secondApp.id, reason: 'Matched the wrong role',
    });
    assert.equal(corrected.status, 'CORRECTED');
    assert.equal(corrected.applicationId, secondApp.id);
    assert.equal(corrected.outcomeType, 'REJECTION');
    assert.equal(ctx.store.db.prepare('SELECT COUNT(*) AS count FROM application_outcome_audit WHERE outcome_id = ?').get(created.id).count, 2);
  } finally { ctx.cleanup(); }
});

test('ambiguous and malformed detections do not silently record', async () => {
  const ctx = await setup();
  try {
    await assert.rejects(async () => ctx.outcomes.detect(detection(ctx, { confidence: 2 })), (error: unknown) => error instanceof OutcomeError && error.code === 'VALIDATION');
    await assert.rejects(async () => ctx.outcomes.detect(detection(ctx, { providerMessageId: '' })), (error: unknown) => error instanceof OutcomeError && error.code === 'VALIDATION');
  } finally { ctx.cleanup(); }
});

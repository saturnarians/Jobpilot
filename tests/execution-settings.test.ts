import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { ExecutionSettingsError, ExecutionSettingsService } from '../packages/execution/src/execution-settings.ts';

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-execution-'));
  const store = new SqliteStore(join(directory, 'test.sqlite'));
  const auth = new AuthService(store);
  const first = await auth.register('first@example.com', 'correct-horse-battery-42');
  const second = await auth.register('second@example.com', 'correct-horse-battery-43');
  const service = new ExecutionSettingsService(store);
  return { directory, store, first, second, service, cleanup() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('execution preference defaults to approval-required and persists per tenant/user', async () => {
  const ctx = await setup();
  try {
    assert.equal((await ctx.service.getPreference(ctx.first.userId, ctx.first.tenantId)).mode, 'APPROVAL_REQUIRED');
    assert.equal((await ctx.service.updatePreference(ctx.first.userId, ctx.first.tenantId, 'AUTONOMOUS')).mode, 'AUTONOMOUS');
    assert.equal((await ctx.service.getPreference(ctx.second.userId, ctx.second.tenantId)).mode, 'APPROVAL_REQUIRED');
    await assert.rejects(async () => ctx.service.updatePreference(ctx.first.userId, ctx.first.tenantId, 'UNRESTRICTED'), (e: unknown) => e instanceof ExecutionSettingsError && e.code === 'VALIDATION');
  } finally { ctx.cleanup(); }
});

test('consent is scoped, expiring, listed and revocable without cross-tenant access', async () => {
  const ctx = await setup();
  try {
    const consent = await ctx.service.grantConsent(ctx.first.userId, ctx.first.tenantId, { scope: 'SUBMIT', target: 'greenhouse', policyVersion: 'v1' });
    assert.equal(consent.scope, 'SUBMIT');
    assert.equal((await ctx.service.listConsents(ctx.first.userId, ctx.first.tenantId)).length, 1);
    assert.equal((await ctx.service.listConsents(ctx.second.userId, ctx.second.tenantId)).length, 0);
    await assert.rejects(async () => ctx.service.revokeConsent(ctx.second.userId, ctx.second.tenantId, consent.id), (e: unknown) => e instanceof ExecutionSettingsError && e.code === 'NOT_FOUND');
    assert.ok((await ctx.service.revokeConsent(ctx.first.userId, ctx.first.tenantId, consent.id)).revokedAt);
    await assert.rejects(async () => ctx.service.revokeConsent(ctx.first.userId, ctx.first.tenantId, consent.id), (e: unknown) => e instanceof ExecutionSettingsError && e.code === 'NOT_FOUND');
  } finally { ctx.cleanup(); }
});

test('invalid and expired consent input is rejected', async () => {
  const ctx = await setup();
  try {
    await assert.rejects(async () => ctx.service.grantConsent(ctx.first.userId, ctx.first.tenantId, { scope: 'ALL' }), (e: unknown) => e instanceof ExecutionSettingsError && e.code === 'VALIDATION');
    await assert.rejects(async () => ctx.service.grantConsent(ctx.first.userId, ctx.first.tenantId, { scope: 'AUTOFILL', expiresAt: '2000-01-01T00:00:00.000Z' }), (e: unknown) => e instanceof ExecutionSettingsError && e.code === 'VALIDATION');
  } finally { ctx.cleanup(); }
});

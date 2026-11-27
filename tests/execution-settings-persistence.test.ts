import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { ExecutionSettingsError, ExecutionSettingsService } from '../packages/execution/src/execution-settings.ts';

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-execution-settings-'));
  const store = new SqliteStore(join(directory, 'test.sqlite'));
  const account = await new AuthService(store).register('person@example.com', 'correct-horse-battery-42');
  const service = new ExecutionSettingsService(store);
  return { directory, store, account, service, cleanup() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('execution preferences are tenant scoped and default to approval required', async () => {
  const ctx = await setup();
  try {
    assert.deepEqual(await ctx.service.getPreference(ctx.account.userId, ctx.account.tenantId), {
      mode: 'APPROVAL_REQUIRED',
      updatedAt: null,
    });
    const updated = await ctx.service.updatePreference(ctx.account.userId, ctx.account.tenantId, 'MANUAL');
    assert.equal(updated.mode, 'MANUAL');
    assert.equal((await ctx.service.getPreference(ctx.account.userId, 'another-tenant')).mode, 'APPROVAL_REQUIRED');
    await assert.rejects(() => ctx.service.updatePreference(ctx.account.userId, ctx.account.tenantId, 'UNSAFE'), ExecutionSettingsError);
  } finally { ctx.cleanup(); }
});

test('execution consent can be granted, listed and revoked exactly once', async () => {
  const ctx = await setup();
  try {
    const consent = await ctx.service.grantConsent(ctx.account.userId, ctx.account.tenantId, {
      scope: 'DRAFT',
      target: 'example.com',
      policyVersion: 'v1',
    }) as { id: string; scope: string; revokedAt: string | null };
    assert.equal(consent.scope, 'DRAFT');
    assert.equal(consent.revokedAt, null);
    assert.equal((await ctx.service.listConsents(ctx.account.userId, ctx.account.tenantId)).length, 1);
    const revoked = await ctx.service.revokeConsent(ctx.account.userId, ctx.account.tenantId, consent.id) as { revokedAt: string | null };
    assert.ok(revoked.revokedAt);
    await assert.rejects(() => ctx.service.revokeConsent(ctx.account.userId, ctx.account.tenantId, consent.id),
      (error: unknown) => error instanceof ExecutionSettingsError && error.code === 'NOT_FOUND');
  } finally { ctx.cleanup(); }
});

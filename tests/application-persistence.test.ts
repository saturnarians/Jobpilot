import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApplicationService, ApplicationError } from '../packages/applications/src/application-service.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-apps-'));
  const store = new SqliteStore(join(directory, 'test.sqlite'));
  const auth = new AuthService(store);
  const first = await auth.register('first@example.com', 'correct-horse-battery-42');
  const second = await auth.register('second@example.com', 'correct-horse-battery-43');
  const service = new ApplicationService(store);
  return { directory, store, service, first, second, cleanup() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('authenticated application records persist across service instances and enforce owner/tenant scope', async () => {
  const ctx = await setup();
  try {
    const created = await ctx.service.create({ userId: ctx.first.userId, jobTitle: 'Engineer', companyName: 'Acme' }, 'key-1', ctx.first.tenantId);
    const secondService = new ApplicationService(ctx.store);
    assert.equal((await secondService.getForUser(created.id, ctx.first.userId, ctx.first.tenantId)).id, created.id);
    assert.equal((await secondService.listForUser(ctx.first.userId, ctx.first.tenantId)).length, 1);
    assert.equal((await secondService.listForUser(ctx.second.userId, ctx.second.tenantId)).length, 0);
    await assert.rejects(() => secondService.getForUser(created.id, ctx.second.userId, ctx.second.tenantId), (error: unknown) => error instanceof ApplicationError && error.code === 'NOT_FOUND');
    await assert.rejects(() => secondService.getForUser(created.id, ctx.first.userId, ctx.second.tenantId), (error: unknown) => error instanceof ApplicationError && error.code === 'NOT_FOUND');
  } finally { ctx.cleanup(); }
});

test('database idempotency survives service recreation and rejects conflicting payloads', async () => {
  const ctx = await setup();
  try {
    const first = await ctx.service.create({ userId: ctx.first.userId, jobTitle: 'Engineer', companyName: 'Acme' }, 'same-key', ctx.first.tenantId);
    const next = await new ApplicationService(ctx.store).create({ userId: ctx.first.userId, jobTitle: 'Engineer', companyName: 'Acme' }, 'same-key', ctx.first.tenantId);
    assert.equal(first.id, next.id);
    await assert.rejects(() => ctx.service.create({ userId: ctx.first.userId, jobTitle: 'Designer', companyName: 'Acme' }, 'same-key', ctx.first.tenantId), (error: unknown) => error instanceof ApplicationError && error.code === 'IDEMPOTENCY_CONFLICT');
  } finally { ctx.cleanup(); }
});

test('rate limit bucket rejects requests over the configured window limit', async () => {
  const ctx = await setup();
  try {
    assert.equal(await ctx.store.consumeRateLimit('login:test', 2, 60_000, 1000), true);
    assert.equal(await ctx.store.consumeRateLimit('login:test', 2, 60_000, 1001), true);
    assert.equal(await ctx.store.consumeRateLimit('login:test', 2, 60_000, 1002), false);
    assert.equal(await ctx.store.consumeRateLimit('login:test', 2, 60_000, 61_001), true);
  } finally { ctx.cleanup(); }
});

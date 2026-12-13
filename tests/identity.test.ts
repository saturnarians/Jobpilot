import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService, IdentityError } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-auth-'));
  const store = new SqliteStore(join(directory, 'test.sqlite'));
  const auth = new AuthService(store);
  return { directory, store, auth, cleanup() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('registration creates an isolated user and tenant', async () => {
  const ctx = await setup();
  try {
    const account = await ctx.auth.register(' Person@example.com ', 'correct-horse-battery-42');
    assert.ok(account.userId);
    assert.ok(account.tenantId);
    const user = ctx.store.db.prepare('SELECT email FROM users WHERE id = ?').get(account.userId) as { email: string };
    assert.equal(user.email, 'person@example.com');
  } finally { ctx.cleanup(); }
});

test('weak passwords and malformed emails are rejected', async () => {
  const ctx = await setup();
  try {
    await assert.rejects(async () => ctx.auth.register('not-an-email', 'correct-horse-battery-42'), IdentityError);
    await assert.rejects(async () => ctx.auth.register('person@example.com', 'short'), (error: unknown) => error instanceof IdentityError && error.code === 'VALIDATION');
  } finally { ctx.cleanup(); }
});

test('duplicate email is rejected without creating a second account', async () => {
  const ctx = await setup();
  try {
    await ctx.auth.register('person@example.com', 'correct-horse-battery-42');
    await assert.rejects(async () => ctx.auth.register('PERSON@example.com', 'correct-horse-battery-43'), (error: unknown) => error instanceof IdentityError && error.code === 'EMAIL_TAKEN');
    assert.equal((ctx.store.db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }).count, 1);
  } finally { ctx.cleanup(); }
});

test('login returns an opaque session token, and only its hash is persisted', async () => {
  const ctx = await setup();
  try {
    const account = await ctx.auth.register('person@example.com', 'correct-horse-battery-42');
    await ctx.auth.verifyEmail(account.verification.token);
    const login = await ctx.auth.login('person@example.com', 'correct-horse-battery-42');
    assert.ok(login.token.length >= 40);
    assert.equal((await ctx.auth.resolveSession(login.token))?.userId, login.userId);
    const row = ctx.store.db.prepare('SELECT token_hash AS tokenHash FROM sessions').get() as { tokenHash: string };
    assert.notEqual(row.tokenHash, login.token);
    assert.equal(await ctx.auth.resolveSession('wrong-token'), null);
  } finally { ctx.cleanup(); }
});

test('invalid credentials do not disclose whether an email exists', async () => {
  const ctx = await setup();
  try {
    const account = await ctx.auth.register('person@example.com', 'correct-horse-battery-42');
    await ctx.auth.verifyEmail(account.verification.token);
    await assert.rejects(async () => ctx.auth.login('person@example.com', 'wrong-password'), (error: unknown) => error instanceof IdentityError && error.code === 'AUTH_INVALID');
    await assert.rejects(async () => ctx.auth.login('missing@example.com', 'wrong-password'), (error: unknown) => error instanceof IdentityError && error.code === 'AUTH_INVALID');
  } finally { ctx.cleanup(); }
});

test('email must be verified before login and verification tokens are single-use', async () => {
  const ctx = await setup();
  try {
    const account = await ctx.auth.register('person@example.com', 'correct-horse-battery-42');
    await assert.rejects(async () => ctx.auth.login('person@example.com', 'correct-horse-battery-42'), (error: unknown) => error instanceof IdentityError && error.code === 'AUTH_INVALID');
    await ctx.auth.verifyEmail(account.verification.token);
    await assert.rejects(async () => ctx.auth.verifyEmail(account.verification.token), (error: unknown) => error instanceof IdentityError && error.code === 'TOKEN_INVALID');
    assert.ok((await ctx.auth.login('person@example.com', 'correct-horse-battery-42')).token);
  } finally { ctx.cleanup(); }
});

test('password reset revokes all existing sessions', async () => {
  const ctx = await setup();
  try {
    const account = await ctx.auth.register('person@example.com', 'correct-horse-battery-42');
    await ctx.auth.verifyEmail(account.verification.token);
    const login = await ctx.auth.login('person@example.com', 'correct-horse-battery-42');
    const reset = await ctx.auth.requestPasswordReset('person@example.com');
    assert.ok(reset);
    await ctx.auth.resetPassword(reset!.token, 'a-new-correct-password-55');
    assert.equal(await ctx.auth.resolveSession(login.token), null);
    assert.ok((await ctx.auth.login('person@example.com', 'a-new-correct-password-55')).token);
    await assert.rejects(async () => ctx.auth.resetPassword(reset!.token, 'another-correct-password-66'), IdentityError);
  } finally { ctx.cleanup(); }
});

test('session renewal rotates the opaque token and invalidates the old token', async () => {
  const ctx = await setup();
  try {
    const account = await ctx.auth.register('person@example.com', 'correct-horse-battery-42');
    await ctx.auth.verifyEmail(account.verification.token);
    const login = await ctx.auth.login('person@example.com', 'correct-horse-battery-42');
    const renewed = await ctx.auth.renewSession(login.token);
    assert.ok(renewed);
    assert.notEqual(renewed!.token, login.token);
    assert.equal(await ctx.auth.resolveSession(login.token), null);
    assert.equal((await ctx.auth.resolveSession(renewed!.token))?.userId, login.userId);
  } finally { ctx.cleanup(); }
});

test('using the dashboard extends a session by 7 days, but never past 14 days after the real sign-in', async (t) => {
  const ctx = await setup();
  const day = 86_400_000;
  const start = Date.parse('2026-12-01T09:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  try {
    const account = await ctx.auth.register('person@example.com', 'correct-horse-battery-42');
    await ctx.auth.verifyEmail(account.verification.token);
    const { token, expiresAt } = await ctx.auth.login('person@example.com', 'correct-horse-battery-42');
    const daysIn = (value: string | null | undefined) => (Date.parse(value!) - start) / day;
    assert.equal(daysIn(expiresAt), 7);
    t.mock.timers.setTime(start + 5 * day);
    assert.equal(daysIn(await ctx.auth.extendSession(token)), 12);
    t.mock.timers.setTime(start + 11 * day);
    assert.equal(daysIn(await ctx.auth.extendSession(token)), 14);
    const renewed = await ctx.auth.renewSession(token);
    assert.equal(daysIn(renewed?.expiresAt), 14, 'swapping the token does not escape the limit');
    t.mock.timers.setTime(start + 14 * day);
    assert.equal(await ctx.auth.extendSession(renewed!.token), null, 'an expired session is not revived');
    assert.equal(await ctx.auth.resolveSession(renewed!.token), null);
  } finally { ctx.cleanup(); }
});

test('logout invalidates a session', async () => {
  const ctx = await setup();
  try {
    const account = await ctx.auth.register('person@example.com', 'correct-horse-battery-42');
    await ctx.auth.verifyEmail(account.verification.token);
    const login = await ctx.auth.login('person@example.com', 'correct-horse-battery-42');
    await ctx.auth.logout(login.token);
    assert.equal(await ctx.auth.resolveSession(login.token), null);
  } finally { ctx.cleanup(); }
});

test('signUp never reveals an existing account and never changes its password', async () => {
  const ctx = await setup();
  try {
    const created = await ctx.auth.signUp('person@example.com', 'correct-horse-battery-42');
    assert.equal(created.kind, 'CREATED');
    // Unverified: a fresh link for the inbox; the first password still stands.
    const pending = await ctx.auth.signUp('PERSON@example.com', 'attacker-chosen-password-1');
    assert.equal(pending.kind, 'PENDING');
    assert.ok(pending.kind === 'PENDING' && pending.verification.token);
    await ctx.auth.verifyEmail(pending.kind === 'PENDING' ? pending.verification.token : '');
    await assert.rejects(ctx.auth.login('person@example.com', 'attacker-chosen-password-1'), IdentityError);
    assert.ok(await ctx.auth.login('person@example.com', 'correct-horse-battery-42'));
    // Verified: only a notice to the owner.
    assert.deepEqual(await ctx.auth.signUp('person@example.com', 'another-password-123'), { kind: 'EXISTS', email: 'person@example.com' });
    assert.equal((ctx.store.db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }).count, 1);
    await assert.rejects(ctx.auth.signUp('person@example.com', 'short'), (error: unknown) => error instanceof IdentityError && error.code === 'VALIDATION');
  } finally { ctx.cleanup(); }
});

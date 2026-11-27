import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { ExtensionAuthError, ExtensionAuthService, EXTENSION_SCOPES } from '../packages/identity/src/extension-auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { InstantApplyError, InstantApplyService } from '../packages/instant-apply/src/instant-apply-service.ts';

const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
const REDIRECT_URI = `https://${EXTENSION_ID}.chromiumapp.org/`;

async function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-ia2-'));
  const store = new SqliteStore(join(directory, 'test.sqlite'));
  const auth = new AuthService(store);
  const account = await auth.register('extension@example.test', 'correct-horse-battery-42');
  const extension = new ExtensionAuthService(store, EXTENSION_ID);
  return {
    directory, store, auth, extension, account,
    cleanup() { store.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

test('extension authorization stores only a hashed one-time code and exchanges it once with PKCE', async () => {
  const ctx = await setup();
  try {
    const { verifier, challenge } = pkce();
    const nonce = randomBytes(24).toString('base64url');
    const issued = await ctx.extension.issueAuthorizationCode(ctx.account.userId, ctx.account.tenantId, {
      extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, nonce, codeChallenge: challenge,
      scopes: [...EXTENSION_SCOPES],
    });
    const row = ctx.store.db.prepare('SELECT code_hash AS codeHash,expires_at AS expiresAt FROM extension_authorization_codes').get() as { codeHash: string; expiresAt: string };
    assert.notEqual(row.codeHash, issued.code);
    assert.equal(row.codeHash, createHash('sha256').update(issued.code).digest('hex'));
    assert.equal(Date.parse(issued.expiresAt) - Date.now() <= 60_000, true);

    const credential = await ctx.extension.exchange({
      code: issued.code, codeVerifier: verifier, extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, nonce,
    });
    assert.equal(credential.tokenType, 'Bearer');
    assert.deepEqual(credential.scopes, [...EXTENSION_SCOPES]);
    const tokenRow = ctx.store.db.prepare('SELECT token_hash AS tokenHash FROM extension_access_tokens').get() as { tokenHash: string };
    assert.notEqual(tokenRow.tokenHash, credential.accessToken);
    const principal = await ctx.extension.resolveAccessToken(credential.accessToken);
    assert.equal(principal?.userId, ctx.account.userId);
    assert.equal(principal?.tenantId, ctx.account.tenantId);
    await assert.rejects(async () => ctx.extension.exchange({
      code: issued.code, codeVerifier: verifier, extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, nonce,
    }), (error: unknown) => error instanceof ExtensionAuthError && error.code === 'AUTH_INVALID');
  } finally { ctx.cleanup(); }
});

test('extension code rejects wrong nonce, client and PKCE verifier without consuming the valid code', async () => {
  const ctx = await setup();
  try {
    const { verifier, challenge } = pkce();
    const nonce = randomBytes(24).toString('base64url');
    const issued = await ctx.extension.issueAuthorizationCode(ctx.account.userId, ctx.account.tenantId, {
      extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, nonce, codeChallenge: challenge,
      scopes: ['instant_apply:intake:create'],
    });
    const exchange = { code: issued.code, codeVerifier: verifier, extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, nonce };
    await assert.rejects(async () => ctx.extension.exchange({ ...exchange, nonce: randomBytes(24).toString('base64url') }), ExtensionAuthError);
    await assert.rejects(async () => ctx.extension.exchange({ ...exchange, extensionId: 'bcdefghijabcdefghijabcdefghijabc' }), ExtensionAuthError);
    await assert.rejects(async () => ctx.extension.exchange({ ...exchange, codeVerifier: randomBytes(32).toString('base64url') }), ExtensionAuthError);
    const credential = await ctx.extension.exchange(exchange);
    assert.deepEqual(credential.scopes, ['instant_apply:intake:create']);
  } finally { ctx.cleanup(); }
});

test('extension authorization rejects scope escalation and expired codes', async () => {
  const ctx = await setup();
  try {
    const { verifier, challenge } = pkce();
    const nonce = randomBytes(24).toString('base64url');
    await assert.rejects(async () => ctx.extension.issueAuthorizationCode(ctx.account.userId, ctx.account.tenantId, {
      extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, nonce, codeChallenge: challenge,
      scopes: ['admin:*'],
    }), (error: unknown) => error instanceof ExtensionAuthError && error.code === 'SCOPE_INVALID');
    const issued = await ctx.extension.issueAuthorizationCode(ctx.account.userId, ctx.account.tenantId, {
      extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, nonce, codeChallenge: challenge,
      scopes: ['instant_apply:intake:create'],
    });
    ctx.store.db.prepare('UPDATE extension_authorization_codes SET expires_at=?').run(new Date(Date.now() - 1_000).toISOString());
    await assert.rejects(async () => ctx.extension.exchange({
      code: issued.code, codeVerifier: verifier, extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, nonce,
    }), (error: unknown) => error instanceof ExtensionAuthError && error.code === 'AUTH_INVALID');
  } finally { ctx.cleanup(); }
});

test('password reset revokes issued extension access tokens', async () => {
  const ctx = await setup();
  try {
    const { verifier, challenge } = pkce();
    const nonce = randomBytes(24).toString('base64url');
    const issued = await ctx.extension.issueAuthorizationCode(ctx.account.userId, ctx.account.tenantId, {
      extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, nonce, codeChallenge: challenge,
      scopes: ['instant_apply:intake:create'],
    });
    const credential = await ctx.extension.exchange({
      code: issued.code, codeVerifier: verifier, extensionId: EXTENSION_ID, redirectUri: REDIRECT_URI, nonce,
    });
    assert.ok(await ctx.extension.resolveAccessToken(credential.accessToken));
    const reset = await ctx.auth.requestPasswordReset('extension@example.test');
    assert.ok(reset);
    await ctx.auth.resetPassword(reset!.token, 'a-new-correct-password-55');
    assert.equal(await ctx.extension.resolveAccessToken(credential.accessToken), null);
  } finally { ctx.cleanup(); }
});

test('extension snapshot intake uses the shared outbox and JobPosting parser', async () => {
  const ctx = await setup();
  try {
    const snapshot = {
      title: 'Platform Engineer',
      description: 'Build resilient systems.',
      siteName: 'Acme Systems',
      visibleText: 'Platform Engineer at Acme Systems. Build resilient systems.',
      structuredData: [JSON.stringify({
        '@context': 'https://schema.org', '@type': 'JobPosting', title: 'Platform Engineer',
        hiringOrganization: { name: 'Acme Systems' }, description: 'Build resilient systems.',
      })],
    };
    const instantApply = new InstantApplyService(ctx.store, { validateUrl: async (value) => new URL(value) });
    const intake = await instantApply.createIntake(ctx.account.userId, ctx.account.tenantId,
      'https://jobs.example.test/platform-engineer', 'extension-intake-1', '1', snapshot);
    assert.equal(intake.session.status, 'PENDING');
    assert.equal((ctx.store.db.prepare('SELECT COUNT(*) AS count FROM instant_apply_outbox').get() as { count: number }).count, 1);
    await instantApply.processPending();
    const completed = await instantApply.getSession(intake.session.id, ctx.account.userId, ctx.account.tenantId);
    assert.equal(completed?.status, 'EXTRACTED');
    assert.equal(completed?.job?.title, 'Platform Engineer');
    assert.equal(completed?.job?.company, 'Acme Systems');
    assert.equal(completed?.job?.description, 'Build resilient systems.');
    assert.equal((ctx.store.db.prepare('SELECT COUNT(*) AS count FROM instant_apply_snapshots').get() as { count: number }).count, 0);
  } finally { ctx.cleanup(); }
});

test('extension snapshots are bounded and idempotency includes snapshot content', async () => {
  const ctx = await setup();
  try {
    const instantApply = new InstantApplyService(ctx.store, { validateUrl: async (value) => new URL(value) });
    const base = { title: 'Role', description: null, siteName: null, visibleText: 'Role details', structuredData: [] };
    const first = await instantApply.createIntake(ctx.account.userId, ctx.account.tenantId,
      'https://jobs.example.test/role', 'same-key', '1', base);
    await assert.rejects(() => instantApply.createIntake(ctx.account.userId, ctx.account.tenantId,
      'https://jobs.example.test/role', 'same-key', '1', { ...base, visibleText: 'Different content' }),
    (error: unknown) => error instanceof InstantApplyError && error.code === 'CONFLICT');
    await assert.rejects(() => instantApply.createIntake(ctx.account.userId, ctx.account.tenantId,
      'https://jobs.example.test/role', 'large-snapshot', '1', { ...base, visibleText: 'x'.repeat(12_001) }),
    (error: unknown) => error instanceof InstantApplyError && error.code === 'VALIDATION');
    assert.equal(first.created, true);
  } finally { ctx.cleanup(); }
});

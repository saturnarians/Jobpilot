import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { AuthService, IdentityError } from '../packages/identity/src/auth-service.ts';
import { ExtensionAuthService } from '../packages/identity/src/extension-auth-service.ts';
import { GoogleSignInError, GoogleSignInService } from '../packages/identity/src/google-sign-in-service.ts';
import { UserAdminError, UserAdminService } from '../packages/identity/src/user-admin-service.ts';
import type { AuthorizationRequest, CallbackChecks, OidcClaims, OidcProviderPort } from '../packages/identity/src/oidc-provider.ts';

/** Stands in for Google: records what it was asked and returns the claims the test sets. */
class FakeProvider implements OidcProviderPort {
  readonly name = 'google' as const;
  claims: OidcClaims = { subject: 'google-sub-1', email: 'ada@example.com', emailVerified: true };
  lastRequest: AuthorizationRequest | undefined;
  lastChecks: CallbackChecks | undefined;
  failExchange = false;
  async authorizationUrl(request: AuthorizationRequest): Promise<URL> {
    this.lastRequest = request;
    return new URL(`https://accounts.example/auth?state=${request.state}`);
  }
  async exchange(_query: string, checks: CallbackChecks): Promise<OidcClaims> {
    this.lastChecks = checks;
    if (this.failExchange) throw new Error('invalid_grant: secret provider detail');
    return this.claims;
  }
}

function setup() {
  const store = new SqliteStore(join(mkdtempSync(join(tmpdir(), 'jobpilot-google-')), 'db.sqlite'));
  const provider = new FakeProvider();
  return { store, provider, google: new GoogleSignInService(store, provider), auth: new AuthService(store), admin: new UserAdminService(store) };
}

async function signIn(google: GoogleSignInService, returnTo = '/launch') {
  const started = await google.start(returnTo);
  return google.finish(`code=abc&state=${started.state}`, started.state);
}

test('first Google sign-in creates a verified, password-less USER account and a working session', async () => {
  const { google, auth, provider } = setup();
  const result = await signIn(google, '/resume');
  assert.equal(result.created, true);
  assert.equal(result.returnTo, '/resume');
  const session = await auth.resolveSession(result.token);
  assert.equal(session?.role, 'USER');
  assert.equal(await auth.hasPassword(result.userId, result.tenantId), false);
  await assert.rejects(auth.login('ada@example.com', ''), IdentityError);
  // PKCE: the challenge sent to Google is the S256 hash of the verifier used at exchange.
  assert.equal(provider.lastRequest?.codeChallenge, createHash('sha256').update(provider.lastChecks!.codeVerifier).digest('base64url'));
  assert.equal(provider.lastChecks?.nonce, provider.lastRequest?.nonce);
});

test('the same Google subject signs in to the same account, even after its Google email changes', async () => {
  const { google, provider } = setup();
  const first = await signIn(google);
  provider.claims = { ...provider.claims, email: 'ada.lovelace@example.com' };
  const second = await signIn(google);
  assert.equal(second.userId, first.userId);
  assert.equal(second.created, false);
});

test('a verified Google email links to an existing verified password account, which keeps its password', async () => {
  const { google, auth } = setup();
  const registered = await auth.register('ada@example.com', 'correct horse battery staple');
  await auth.verifyEmail(registered.verification.token);
  const result = await signIn(google);
  assert.equal(result.userId, registered.userId);
  assert.equal(result.linked, true);
  assert.equal(await auth.hasPassword(registered.userId, registered.tenantId), true);
  assert.ok(await auth.login('ada@example.com', 'correct horse battery staple'));
});

test('linking to an unverified account clears its password and sessions (pre-account takeover defence)', async () => {
  const { google, auth, store } = setup();
  // An attacker registers the victim's email first but never verifies the inbox.
  const squatted = await auth.register('ada@example.com', 'attacker chosen password');
  const result = await signIn(google);
  assert.equal(result.userId, squatted.userId);
  assert.equal(await auth.hasPassword(squatted.userId, squatted.tenantId), false);
  await assert.rejects(auth.login('ada@example.com', 'attacker chosen password'), IdentityError);
  const tokens = await store.query('SELECT 1 FROM account_tokens WHERE user_id = $1', [squatted.userId]);
  assert.equal(tokens.length, 0, 'the pending verification link is void too');
});

test('an email Google has not verified is never matched or used to create an account', async () => {
  const { google, auth, provider } = setup();
  const registered = await auth.register('ada@example.com', 'correct horse battery staple');
  await auth.verifyEmail(registered.verification.token);
  provider.claims = { subject: 'someone-else', email: 'ada@example.com', emailVerified: false };
  await assert.rejects(signIn(google), (error: unknown) => error instanceof GoogleSignInError && error.code === 'EMAIL_UNVERIFIED');
});

test('state must match the browser cookie, is single use and expires', async () => {
  const { google, store } = setup();
  const started = await google.start('/launch');
  const reject = (query: string, cookie: string | undefined) => assert.rejects(google.finish(query, cookie),
    (error: unknown) => error instanceof GoogleSignInError && error.code === 'STATE_INVALID');
  await reject(`code=abc&state=${started.state}`, undefined); // No cookie: a callback link sent to a victim.
  await reject(`code=abc&state=${started.state}`, 'some-other-state');
  await google.finish(`code=abc&state=${started.state}`, started.state);
  await reject(`code=abc&state=${started.state}`, started.state); // Replay.

  const expired = await google.start('/launch');
  await store.execute('UPDATE oauth_login_states SET expires_at = $1', [new Date(Date.now() - 1000).toISOString()]);
  await reject(`code=abc&state=${expired.state}`, expired.state);
});

test('a provider error or a failed exchange is reported without the provider message', async () => {
  const { google, provider } = setup();
  const cancelled = await google.start('/launch');
  await assert.rejects(google.finish(`error=access_denied&state=${cancelled.state}`, cancelled.state),
    (error: unknown) => error instanceof GoogleSignInError && error.code === 'PROVIDER_REJECTED');
  provider.failExchange = true;
  const failing = await google.start('/launch');
  await assert.rejects(google.finish(`code=abc&state=${failing.state}`, failing.state),
    (error: unknown) => error instanceof GoogleSignInError && !String(error.message).includes('secret provider detail'));
});

test('suspension blocks Google and password sign-in, ends sessions and extension tokens, and is audited', async () => {
  const { google, auth, admin, store } = setup();
  const first = await signIn(google);
  const extension = new ExtensionAuthService(store, 'a'.repeat(32));
  await store.execute(`INSERT INTO extension_access_tokens (token_hash, user_id, tenant_id, extension_id, scopes_json, expires_at, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7)`, [createHash('sha256').update('x'.repeat(43)).digest('hex'), first.userId, first.tenantId, 'a'.repeat(32),
    JSON.stringify(['instant_apply:sessions:read']), new Date(Date.now() + 60_000).toISOString(), new Date().toISOString()]);
  assert.ok(await extension.resolveAccessToken('x'.repeat(43)), 'token works before suspension');

  await admin.suspend('cli:ops', first.userId, 'chargeback fraud review');
  assert.equal(await auth.resolveSession(first.token), null);
  assert.equal(await extension.resolveAccessToken('x'.repeat(43)), null);
  await assert.rejects(signIn(google), (error: unknown) => error instanceof IdentityError && error.code === 'ACCOUNT_SUSPENDED');

  await admin.unsuspend('cli:ops', first.userId);
  assert.ok(await signIn(google));
  const log = await admin.auditLog();
  assert.deepEqual(log.map((entry) => entry.action).sort(), ['user.suspend', 'user.unsuspend']);
  assert.equal(log.find((entry) => entry.action === 'user.suspend')?.details.reason, 'chargeback fraud review');
});

test('roles: promotion shows on the session, and the last active admin cannot be removed', async () => {
  const { google, auth, admin } = setup();
  const user = await signIn(google);
  await admin.setRole('cli:ops', user.userId, 'ADMIN');
  assert.equal((await auth.resolveSession(user.token))?.role, 'ADMIN');
  await assert.rejects(admin.setRole('cli:ops', user.userId, 'USER'), (error: unknown) => error instanceof UserAdminError && error.code === 'LAST_ADMIN');
  await assert.rejects(admin.suspend('cli:ops', user.userId, 'test'), (error: unknown) => error instanceof UserAdminError && error.code === 'LAST_ADMIN');
  await assert.rejects(admin.setRole('cli:ops', user.userId, 'OWNER'), (error: unknown) => error instanceof UserAdminError && error.code === 'VALIDATION');
});

test('renewal keeps the original sign-in time, so a renewed session does not count as a fresh sign-in', async () => {
  const { google, auth, store } = setup();
  const first = await signIn(google);
  await store.execute('UPDATE sessions SET authenticated_at = $1', [new Date(Date.now() - 60 * 60_000).toISOString()]);
  const renewed = await auth.renewSession(first.token);
  assert.ok(renewed);
  assert.equal(await auth.signedInWithin(renewed.token, 15 * 60_000), false);
  const fresh = await signIn(google);
  assert.equal(await auth.signedInWithin(fresh.token, 15 * 60_000), true);
});

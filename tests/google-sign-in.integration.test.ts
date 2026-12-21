/**
 * End-to-end Google sign-in through the real API process and the real openid-client, against a local fake
 * OpenID issuer that signs RS256 ID tokens and checks PKCE, client secret and redirect_uri like Google does.
 * (The fake issuer is reachable only because NODE_ENV=test enables JOBPILOT_OIDC_TEST_ISSUER.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApi } from './support/start-api.ts';
import type { AddressInfo } from 'node:net';

const CLIENT_ID = 'jobpilot-test.apps.googleusercontent.com';
const CLIENT_SECRET = 'test-secret';

interface IssuedCode { nonce: string; challenge: string; redirectUri: string; }

async function startFakeIssuer(claims: () => Record<string, unknown>) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const codes = new Map<string, IssuedCode>();
  let base = '';
  const server: Server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', base);
    const json = (status: number, body: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks`,
        response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post'], code_challenge_methods_supported: ['S256'] });
    }
    if (url.pathname === '/jwks') return json(200, { keys: [jwk] });
    if (url.pathname === '/token' && request.method === 'POST') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const form = new URLSearchParams(body);
      const issued = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const verifier = form.get('code_verifier') ?? '';
      if (!issued || form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== CLIENT_SECRET
        || form.get('redirect_uri') !== issued.redirectUri || createHash('sha256').update(verifier).digest('base64url') !== issued.challenge) {
        return json(400, { error: 'invalid_grant' });
      }
      const now = Math.floor(Date.now() / 1000);
      const payload = { iss: base, aud: CLIENT_ID, iat: now, exp: now + 300, nonce: issued.nonce, ...claims() };
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const signingInput = `${encode({ alg: 'RS256', kid: 'test-key', typ: 'JWT' })}.${encode(payload)}`;
      const signature = createSign('RSA-SHA256').update(signingInput).sign(privateKey).toString('base64url');
      return json(200, { access_token: 'discarded', token_type: 'Bearer', expires_in: 300, id_token: `${signingInput}.${signature}` });
    }
    json(404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** Plays Google's consent screen: accepts the authorization request and returns the callback query. */
  const authorize = (authorizationUrl: string): { redirectUri: string; query: string } => {
    const url = new URL(authorizationUrl);
    assert.equal(url.origin, base);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
    const code = randomBytes(16).toString('hex');
    const redirectUri = url.searchParams.get('redirect_uri')!;
    codes.set(code, { nonce: url.searchParams.get('nonce')!, challenge: url.searchParams.get('code_challenge')!, redirectUri });
    return { redirectUri, query: new URLSearchParams({ code, state: url.searchParams.get('state')! }).toString() };
  };
  return { base, authorize, close: () => server.close() };
}

const cookieValue = (response: Response, name: string) => response.headers.getSetCookie()
  .map((cookie) => cookie.split(';')[0]).find((pair) => pair.startsWith(`${name}=`));

test('Google sign-in end to end: start → consent → callback → signed-in session', async (t) => {
  let sub = 'google-sub-42';
  let emailVerified = true;
  const issuer = await startFakeIssuer(() => ({ sub, email: 'grace@example.com', email_verified: emailVerified, name: 'Grace' }));
  const api = await startApi({ GOOGLE_OAUTH_CLIENT_ID: CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
    GOOGLE_OAUTH_REDIRECT_URI: 'http://127.0.0.1:1/api/v1/auth/google/callback', JOBPILOT_OIDC_TEST_ISSUER: issuer.base });
  t.after(() => { api.stop(); issuer.close(); });

  const begin = async (returnTo: string) => {
    const start = await fetch(`${api.base}/api/v1/auth/google/start?returnTo=${encodeURIComponent(returnTo)}`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    const stateCookie = cookieValue(start, 'jobpilot_google_state');
    assert.ok(stateCookie);
    assert.match(start.headers.getSetCookie().join('\n'), /jobpilot_google_state=[^;]+; HttpOnly; SameSite=Lax; Path=\/api\/v1\/auth\/google/);
    return { stateCookie, consent: issuer.authorize(start.headers.get('location')!) };
  };

  const login = await fetch(`${api.base}/login`);
  assert.match(await login.text(), /Continue with Google/);

  // An open-redirect attempt in returnTo falls back to the dashboard.
  const { stateCookie, consent } = await begin('https://evil.example/');
  assert.equal(consent.redirectUri, 'http://127.0.0.1:1/api/v1/auth/google/callback');
  const callback = await fetch(`${api.base}/api/v1/auth/google/callback?${consent.query}`, { redirect: 'manual', headers: { cookie: stateCookie } });
  assert.equal(callback.status, 200);
  const page = await callback.text();
  assert.match(page, /<meta http-equiv="refresh" content="0;url=\/dashboard">/);
  const session = cookieValue(callback, 'jobpilot_session');
  assert.ok(session, 'session cookie set alongside the cleared state cookie');
  assert.match(callback.headers.getSetCookie().join('\n'), /jobpilot_google_state=; .*Max-Age=0/);

  const me = await fetch(`${api.base}/api/v1/auth/me`, { headers: { cookie: session } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).data.role, 'USER');

  // Replaying the same callback fails: the state was single use.
  const replay = await fetch(`${api.base}/api/v1/auth/google/callback?${consent.query}`, { redirect: 'manual', headers: { cookie: stateCookie } });
  assert.equal(replay.status, 302);
  assert.equal(replay.headers.get('location'), '/login?error=google');

  // Login CSRF: a valid callback opened in a browser that did not start the flow is refused.
  const other = await begin('/launch');
  const csrf = await fetch(`${api.base}/api/v1/auth/google/callback?${other.consent.query}`, { redirect: 'manual' });
  assert.equal(csrf.headers.get('location'), '/login?error=google');

  // A new Google account whose email Google has not verified is refused with a specific message.
  sub = 'google-sub-unverified'; emailVerified = false;
  const unverified = await begin('/launch');
  const refused = await fetch(`${api.base}/api/v1/auth/google/callback?${unverified.consent.query}`, { redirect: 'manual', headers: { cookie: unverified.stateCookie } });
  assert.equal(refused.headers.get('location'), '/login?error=email_unverified');
  const message = await (await fetch(`${api.base}/login?error=email_unverified`)).text();
  assert.match(message, /has not verified that email address/);
});

test('Google routes report disabled, and the button leads back to sign in with an explanation, when not configured', async (t) => {
  const api = await startApi({});
  t.after(() => api.stop());
  const start = await fetch(`${api.base}/api/v1/auth/google/start`, { redirect: 'manual' });
  assert.equal(start.status, 404);
  assert.equal((await start.json()).error.code, 'GOOGLE_SIGNIN_DISABLED');
  for (const path of ['/login', '/signup']) assert.match(await (await fetch(`${api.base}${path}`)).text(), /id="google" href="\/login\?error=google_off&amp;returnTo=%2Fdashboard"/);
  assert.match(await (await fetch(`${api.base}/login?error=google_off`)).text(), /Google sign-in is not switched on yet/);
});

test('admin routes: a USER session is refused; an ADMIN session reads the audit log', async (t) => {
  const issuer = await startFakeIssuer(() => ({ sub: 'admin-sub', email: 'ops@example.com', email_verified: true }));
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-google-admin-'));
  const dbPath = join(directory, 'jobpilot.sqlite');
  const api = await startApi({ GOOGLE_OAUTH_CLIENT_ID: CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
    GOOGLE_OAUTH_REDIRECT_URI: 'http://127.0.0.1:1/api/v1/auth/google/callback', JOBPILOT_OIDC_TEST_ISSUER: issuer.base, JOBPILOT_DB_PATH: dbPath });
  t.after(() => { api.stop(); issuer.close(); });

  const start = await fetch(`${api.base}/api/v1/auth/google/start`, { redirect: 'manual' });
  const consent = issuer.authorize(start.headers.get('location')!);
  const callback = await fetch(`${api.base}/api/v1/auth/google/callback?${consent.query}`, { redirect: 'manual', headers: { cookie: cookieValue(start, 'jobpilot_google_state')! } });
  const session = cookieValue(callback, 'jobpilot_session')!;
  const userId = (await (await fetch(`${api.base}/api/v1/auth/me`, { headers: { cookie: session } })).json()).data.userId;

  assert.equal((await fetch(`${api.base}/api/v1/admin/audit-log`, { headers: { cookie: session } })).status, 403);

  // Promote through the service, as the admin CLI will, against the same database file.
  const { SqliteStore } = await import('../packages/persistence/src/sqlite-store.ts');
  const { UserAdminService } = await import('../packages/identity/src/user-admin-service.ts');
  const store = new SqliteStore(dbPath);
  await new UserAdminService(store).setRole('cli:test', userId, 'ADMIN');
  store.close();

  const log = await fetch(`${api.base}/api/v1/admin/audit-log`, { headers: { cookie: session } });
  assert.equal(log.status, 200);
  const entries = (await log.json()).data;
  assert.equal(entries[0].action, 'user.role.set');
  assert.deepEqual(entries[0].details, { from: 'USER', to: 'ADMIN' });
});

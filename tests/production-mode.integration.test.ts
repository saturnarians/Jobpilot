/**
 * The API started exactly as deploy/compose.production.yml starts it (NODE_ENV=production, behind a trusted proxy),
 * with a fake email service: real emails carry working links, no development shortcuts leak, cookies are Secure,
 * the browser origin is enforced, and rate limits apply per client rather than to everyone behind the proxy.
 */
import test from 'node:test';
import { SIGN_IN_LIMITS } from '../apps/api/src/http/sign-in-limits.ts';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startApi } from './support/start-api.ts';

const ORIGIN = 'https://203-0-113-5.sslip.io';

test('production mode end to end: sign-up, emailed verification, sign-in, password reset', async (t) => {
  const inbox: Array<Record<string, string>> = [];
  const gateway = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    inbox.push(JSON.parse(body));
    response.writeHead(202).end();
  });
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const api = await startApi({
    NODE_ENV: 'production', APP_ORIGIN: ORIGIN, JOBPILOT_TRUST_PROXY: '1',
    EMAIL_DELIVERY_URL: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/send`, EMAIL_DELIVERY_TOKEN: 'gateway-token',
    JOBPILOT_DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  });
  t.after(() => { api.stop(); gateway.close(); });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${api.base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': '198.51.100.1', ...headers }, body: JSON.stringify(body) });
  const nextEmail = async (count: number) => {
    for (let attempt = 0; attempt < 60 && inbox.length < count; attempt++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(inbox.length, count);
    return inbox[count - 1]!;
  };
  const tokenFrom = (link: string) => decodeURIComponent(new URL(link).hash.replace('#token=', ''));

  // Another site cannot post to the API from a browser.
  assert.equal((await post('/api/v1/auth/register', { email: 'x@example.com', password: 'correct horse battery staple' }, { origin: 'https://evil.example' })).status, 403);

  const registered = await post('/api/v1/auth/register', { email: 'ada@example.com', password: 'correct horse battery staple' });
  assert.equal(registered.status, 202);
  assert.deepEqual((await registered.json()).data, { verificationRequired: true }, 'no development token in production');
  const verification = await nextEmail(1);
  assert.match(verification.link!, /^https:\/\/203-0-113-5\.sslip\.io\/verify-email#token=/);
  assert.equal((await post('/api/v1/auth/verify-email', { token: tokenFrom(verification.link!) })).status, 200);

  const login = await post('/api/v1/auth/login', { email: 'ada@example.com', password: 'correct horse battery staple' });
  assert.equal(login.status, 200);
  assert.match(login.headers.get('set-cookie') ?? '', /; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+; Secure/);

  // Forgot password: the emailed link opens /reset-password, and the new password replaces the old one.
  const reset = await post('/api/v1/auth/password-reset/request', { email: 'ada@example.com' });
  assert.deepEqual((await reset.json()).data, { accepted: true });
  const resetEmail = await nextEmail(2);
  assert.equal(resetEmail.template, 'jobpilot-password-reset');
  assert.match(resetEmail.link!, /^https:\/\/203-0-113-5\.sslip\.io\/reset-password#token=/);
  assert.equal((await post('/api/v1/auth/password-reset/confirm', { token: tokenFrom(resetEmail.link!), password: 'a brand new passphrase' })).status, 200);
  assert.equal((await post('/api/v1/auth/login', { email: 'ada@example.com', password: 'correct horse battery staple' })).status, 401);
  assert.equal((await post('/api/v1/auth/login', { email: 'ada@example.com', password: 'a brand new passphrase' })).status, 200);
  assert.equal((await fetch(`${api.base}/reset-password`)).status, 200);
});

test('behind the proxy, rate limits are per client, not shared by everyone', async (t) => {
  const api = await startApi({
    NODE_ENV: 'production', APP_ORIGIN: ORIGIN, JOBPILOT_TRUST_PROXY: '1',
    EMAIL_DELIVERY_URL: 'http://127.0.0.1:9/unreachable', EMAIL_DELIVERY_TOKEN: 'unused',
    JOBPILOT_DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  });
  t.after(() => api.stop());
  const register = (client: string, n: number) => fetch(`${api.base}/api/v1/auth/register`, { method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': client },
    body: JSON.stringify({ email: `user${n}@example.com`, password: 'correct horse battery staple' }) });
  // Generous per address (a mobile network puts many people behind one), tight per email.
  const perAddress = SIGN_IN_LIMITS.register.perAddress;
  const statuses = await Promise.all(Array.from({ length: perAddress + 1 }, (_, n) => register('198.51.100.20', n).then((response) => response.status)));
  assert.equal(statuses.filter((status) => status === 202).length, perAddress, `${perAddress} sign-ups an hour per address`);
  assert.equal(statuses.filter((status) => status === 429).length, 1);
  assert.equal((await register('198.51.100.21', 999)).status, 202, 'a different person behind the same proxy is unaffected');
  const sameEmail = [];
  for (let n = 0; n < SIGN_IN_LIMITS.register.perEmail + 1; n++) sameEmail.push((await register(`198.51.100.${30 + n}`, 500)).status);
  assert.deepEqual(sameEmail, [...Array(SIGN_IN_LIMITS.register.perEmail).fill(202), 429], 'the same email is limited from any address');
});

test('a stranger guessing at an account does not lock its owner out, and guesses from many networks are still capped', async (t) => {
  const api = await startApi({
    NODE_ENV: 'production', APP_ORIGIN: ORIGIN, JOBPILOT_TRUST_PROXY: '1',
    EMAIL_DELIVERY_URL: 'http://127.0.0.1:9/unreachable', EMAIL_DELIVERY_TOKEN: 'unused',
    JOBPILOT_DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  });
  t.after(() => api.stop());
  const guess = async (client: string) => (await fetch(`${api.base}/api/v1/auth/login`, { method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, 'x-forwarded-for': client },
    body: JSON.stringify({ email: 'owner@example.com', password: 'not the right password' }) })).status;
  const count = (statuses: number[], status: number) => statuses.filter((each) => each === status).length;
  const { perEmailAndNetwork, perEmail } = SIGN_IN_LIMITS.login;

  // One machine, a new IPv6 address in its own /64 every time, trying more often than the whole per-email limit.
  const stranger = await Promise.all(Array.from({ length: perEmail + 5 }, (_, n) => guess(`2001:db8:1:2::${(n + 1).toString(16)}`)));
  assert.equal(count(stranger, 401), perEmailAndNetwork);
  assert.equal(count(stranger, 429), perEmail + 5 - perEmailAndNetwork);
  assert.equal(await guess('198.51.100.40'), 401, 'the owner, elsewhere, still gets their password checked');

  const spread = await Promise.all(Array.from({ length: perEmail }, (_, n) => guess(`203.0.113.${n + 1}`)));
  assert.equal(count(spread, 401), perEmail - perEmailAndNetwork - 1, 'every network together stays under the per-email limit');
});

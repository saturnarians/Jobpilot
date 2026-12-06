import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startApi } from './support/start-api.ts';

test('sign-up emails a verification link with the token in the fragment, and the pages are served', async (t) => {
  const delivered: Array<Record<string, string>> = [];
  const gateway = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    assert.equal(request.headers.authorization, 'Bearer gateway-token');
    delivered.push(JSON.parse(body));
    response.writeHead(202).end();
  });
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const api = await startApi({ EMAIL_DELIVERY_URL: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/send`,
    EMAIL_DELIVERY_TOKEN: 'gateway-token', APP_ORIGIN: 'https://app.jobpilot.example/' });
  t.after(() => { api.stop(); gateway.close(); });

  for (const path of ['/signup', '/verify-email']) assert.equal((await fetch(`${api.base}${path}`)).status, 200);
  const registered = await fetch(`${api.base}/api/v1/auth/register`, { method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://app.jobpilot.example' }, body: JSON.stringify({ email: 'mo@example.com', password: 'correct horse battery staple' }) });
  assert.equal(registered.status, 202);
  for (let attempt = 0; attempt < 50 && delivered.length === 0; attempt++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(delivered.length, 1);
  const email = delivered[0]!;
  assert.equal(email.to, 'mo@example.com');
  assert.equal(email.template, 'jobpilot-email-verification');
  assert.equal(email.link, `https://app.jobpilot.example/verify-email#token=${encodeURIComponent(email.token!)}`);

  // The emailed token verifies the account, once.
  const verify = () => fetch(`${api.base}/api/v1/auth/verify-email`, { method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://app.jobpilot.example' }, body: JSON.stringify({ token: email.token }) });
  assert.equal((await verify()).status, 200);
  assert.notEqual((await verify()).status, 200);
});

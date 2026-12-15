import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { renderAdminPage } from '../apps/api/src/pages/admin.ts';
import { signUp, startApi } from './support/start-api.ts';

test('the admin page script parses and has no backslashes to lose in the template', () => {
  const { html } = renderAdminPage();
  const script = html.match(/<script nonce="[^"]+">([\s\S]*)<\/script>/)![1];
  assert.doesNotThrow(() => new Function(script));
  assert.ok(!script.includes('\\'));
  assert.ok(!html.includes('innerHTML'), 'everything is built as text nodes');
});

test('/admin: the page is a shell; only admins get its data, and it shows each report', async (t) => {
  const api = await startApi({});
  t.after(() => api.stop());
  const user = await signUp(api.base, 'user@example.com');
  const admin = await signUp(api.base, 'admin@example.com');
  const db = new DatabaseSync(api.dbPath);
  db.prepare("UPDATE users SET role = 'ADMIN' WHERE email = 'admin@example.com'").run();
  db.close();

  const page = await fetch(`${api.base}/admin`, { headers: { cookie: user } });
  assert.equal(page.status, 200);
  const html = await page.text();
  for (const heading of ['Health', 'Queues', 'Users and retention', 'Matches per user', 'Form filling', 'Job sources', 'Audit log']) assert.ok(html.includes(heading), heading);
  assert.ok(!html.includes('user@example.com'), 'the page itself carries no data');

  const reports = ['/api/v1/admin/status', '/api/v1/admin/retention?weeks=8', '/api/v1/admin/matches?days=7', '/api/v1/admin/accuracy?days=30', '/api/v1/admin/job-sources/health', '/api/v1/admin/audit-log?limit=50'];
  for (const path of reports) {
    assert.equal((await fetch(`${api.base}${path}`, { headers: { cookie: user } })).status, 403, `user: ${path}`);
    const response = await fetch(`${api.base}${path}`, { headers: { cookie: admin } });
    assert.ok([200, 503].includes(response.status), `admin: ${path} ${response.status}`); // status is 503 while the worker isn't running
    assert.ok((await response.json()).data, path);
  }
  const dashboard = await (await fetch(`${api.base}/dashboard`, { headers: { cookie: admin } })).text();
  assert.match(dashboard, /<a href="\/admin">.*?Admin<\/a>/);
});

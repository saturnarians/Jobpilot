/** Superadmins add and remove admins from the API and the /admin page; nobody else can, and superadmins are out of reach of the web. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { signUp, startApi } from './support/start-api.ts';
import { testDb } from './support/test-db.ts';

const chrome = [process.env.JOBPILOT_CHROME_PATH, process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium'].find((path) => path && existsSync(path));
const PASSWORD = 'correct horse battery staple';

async function setup(t: { after(fn: () => void): void }) {
  const api = await startApi();
  t.after(() => api.stop());
  const cookies = { boss: await signUp(api.base, 'boss@example.com'), admin: await signUp(api.base, 'admin@example.com'), user: await signUp(api.base, 'user@example.com') };
  const sql = async (text: string) => { const db = await testDb(api); try { await db.exec(text); } finally { await db.close(); } };
  await sql("UPDATE users SET role = 'SUPERADMIN' WHERE email = 'boss@example.com'; UPDATE users SET role = 'ADMIN' WHERE email = 'admin@example.com'");
  const call = async (cookie: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${api.base}/api/v1/admin/admins`, { method: body ? 'POST' : 'GET', headers: { cookie, origin: api.base, 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, ...await response.json() };
  };
  return { api, cookies, sql, call };
}

test('API: only a superadmin with the right password changes admins, at once and on the record', async (t) => {
  const { api, cookies, sql, call } = await setup(t);
  const promote = { email: 'User@example.com ', role: 'ADMIN', password: PASSWORD };
  for (const cookie of [cookies.user, cookies.admin]) {
    assert.equal((await call(cookie)).error.code, 'SUPERADMIN_REQUIRED');
    assert.equal((await call(cookie, promote)).status, 403);
  }
  assert.equal((await call(cookies.boss, { ...promote, password: 'wrong password here' })).error.code, 'AUTH_INVALID');
  assert.equal((await call(cookies.boss, promote, { origin: 'https://evil.example' })).error.code, 'CSRF_REJECTED');
  assert.equal((await fetch(`${api.base}/api/v1/admin/status`, { headers: { cookie: cookies.user } })).status, 403, 'nothing changed yet');

  assert.deepEqual((await call(cookies.boss, promote)).data, { email: 'user@example.com', role: 'ADMIN' });
  assert.notEqual((await fetch(`${api.base}/api/v1/admin/status`, { headers: { cookie: cookies.user } })).status, 403);
  assert.deepEqual((await call(cookies.boss)).data.map((item: { email: string }) => item.email), ['boss@example.com', 'admin@example.com', 'user@example.com']);
  assert.equal((await call(cookies.boss, { ...promote, role: 'USER' })).data.role, 'USER');
  assert.equal((await fetch(`${api.base}/api/v1/admin/status`, { headers: { cookie: cookies.user } })).status, 403);

  // The web can neither make a superadmin nor touch one, and only verified, active accounts qualify.
  assert.equal((await call(cookies.boss, { ...promote, role: 'SUPERADMIN' })).status, 400);
  assert.match((await call(cookies.boss, { email: 'boss@example.com', role: 'USER', password: PASSWORD })).error.message, /only be changed on the server/);
  await sql("UPDATE users SET email_verified_at = NULL WHERE email = 'user@example.com'");
  assert.match((await call(cookies.boss, promote)).error.message, /verified email/);

  const audit = await (await fetch(`${api.base}/api/v1/admin/audit-log`, { headers: { cookie: cookies.boss } })).json();
  assert.deepEqual(audit.data.map((entry: { details: unknown }) => entry.details), [{ from: 'ADMIN', to: 'USER' }, { from: 'USER', to: 'ADMIN' }]);
});

test('password guesses are limited', async (t) => {
  const { cookies, call } = await setup(t);
  let last = 0;
  for (let attempt = 0; attempt < 11; attempt++) last = (await call(cookies.boss, { email: 'user@example.com', role: 'ADMIN', password: 'wrong password here' })).status;
  assert.equal(last, 429);
});

test('/admin/accounts in Chrome: a superadmin makes and removes an admin; an admin sees no controls', { skip: !chrome && 'no Chrome on this machine' }, async (t) => {
  const { api, cookies } = await setup(t);
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: chrome!, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const open = async (cookie: string) => {
    const context = await browser.newContext();
    const [name, value] = cookie.split('=') as [string, string];
    await context.addCookies([{ name, value, url: api.base }]);
    const page = await context.newPage();
    await page.goto(`${api.base}/admin/accounts`);
    await page.waitForSelector('#content-body:not([hidden])');
    return page;
  };
  const boss = await open(cookies.boss);
  for (const [button, message, listed] of [['Make admin', 'user@example.com is now an admin.', 1], ['Remove admin', 'user@example.com is no longer an admin.', 0]] as const) {
    await boss.fill('#admin-email', 'user@example.com');
    await boss.fill('#admin-proof', PASSWORD);
    await boss.click(`button:text("${button}")`);
    await boss.waitForFunction((text) => document.getElementById('admin-result')!.textContent === text, message);
    await boss.waitForFunction((count) => [...document.querySelectorAll('#admin-table tbody tr')].filter((row) => row.textContent!.includes('user@example.com')).length === count, listed);
    assert.equal(await boss.inputValue('#admin-proof'), '', 'the password is cleared');
  }
  const admin = await open(cookies.admin);
  assert.ok(await admin.isVisible('#support-form'));
  assert.equal(await admin.isVisible('#admins'), false);
});

test('migration 031 keeps existing roles and then allows SUPERADMIN', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'jobpilot-031-')), 'db.sqlite');
  new SqliteStore(path).close();
  const db = new DatabaseSync(path);
  db.exec(`ALTER TABLE users ADD COLUMN old TEXT NOT NULL DEFAULT 'USER' CHECK (old IN ('USER','ADMIN')); ALTER TABLE users DROP COLUMN role;
    ALTER TABLE users RENAME COLUMN old TO role; DELETE FROM schema_migrations WHERE version = 31;
    INSERT INTO tenants (id, name, created_at) VALUES ('t1', 'A', '2026-01-01'), ('t2', 'B', '2026-01-01');
    INSERT INTO users (id, tenant_id, email, password_hash, created_at, role) VALUES ('a', 't1', 'a@example.com', 'x', '2026-01-01', 'ADMIN'), ('b', 't2', 'b@example.com', 'x', '2026-01-01', 'USER')`);
  assert.throws(() => db.exec("UPDATE users SET role = 'SUPERADMIN' WHERE id = 'a'"), /CHECK/);
  db.close();
  new SqliteStore(path).close();
  const after = new DatabaseSync(path);
  assert.deepEqual(after.prepare('SELECT role FROM users ORDER BY id').all().map((row) => row.role), ['ADMIN', 'USER']);
  after.exec("UPDATE users SET role = 'SUPERADMIN' WHERE id = 'a'");
  assert.throws(() => after.exec("UPDATE users SET role = 'OWNER' WHERE id = 'a'"), /CHECK/);
  assert.equal(after.prepare('PRAGMA foreign_key_check').all().length, 0);
  after.close();
});

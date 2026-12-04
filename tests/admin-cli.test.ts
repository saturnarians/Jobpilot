import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The CLI opens the database named by the environment, exactly as in production.
const directory = mkdtempSync(join(tmpdir(), 'jobpilot-admin-cli-'));
process.env.JOBPILOT_DB_PATH = join(directory, 'db.sqlite');
process.env.CV_STORAGE_DIR = join(directory, 'cvs');
delete process.env.PAYSTACK_SECRET_KEY;

const { run } = await import('../apps/admin-cli/src/main.ts');
const { SqliteStore } = await import('../packages/persistence/src/sqlite-store.ts');
const { AuthService } = await import('../packages/identity/src/auth-service.ts');

async function cli(...args: string[]): Promise<{ code: number; output: string }> {
  const lines: string[] = [];
  const code = await run(args, (line) => lines.push(line));
  return { code, output: lines.join('\n') };
}

async function seedUser(email: string): Promise<{ userId: string; token: string }> {
  const store = new SqliteStore();
  try {
    const auth = new AuthService(store);
    const created = await auth.register(email, 'correct horse battery staple');
    await auth.verifyEmail(created.verification.token);
    const login = await auth.login(email, 'correct horse battery staple');
    return { userId: created.userId, token: login.token };
  } finally { store.close(); }
}

async function sessionResolves(token: string): Promise<boolean> {
  const store = new SqliteStore();
  try { return (await new AuthService(store).resolveSession(token)) !== null; } finally { store.close(); }
}

const ada = await seedUser('ada@example.com');
const grace = await seedUser('grace@example.com');

test('users list and show, as a table or JSON', async () => {
  const listed = await cli('users', 'list');
  assert.equal(listed.code, 0);
  assert.match(listed.output, /email\s+id\s+role\s+status\s+signIn\s+created/);
  assert.match(listed.output, /ada@example\.com .*USER\s+ACTIVE\s+password/);
  const searched = JSON.parse((await cli('users', 'list', '--search', 'grace', '--json')).output);
  assert.deepEqual(searched.map((user: { email: string }) => user.email), ['grace@example.com']);
  const shown = JSON.parse((await cli('users', 'show', ada.userId, '--json')).output);
  assert.equal(shown.email, 'ada@example.com');
  // LIKE wildcards in --search are literal.
  assert.equal(JSON.parse((await cli('users', 'list', '--search', '%', '--json')).output).length, 0);
});

test('role, suspend and unsuspend are applied and audited with the operator as actor', async () => {
  assert.equal((await cli('users', 'role', 'ada@example.com', 'admin')).code, 0);
  await assert.rejects(cli('users', 'suspend', 'grace@example.com'), /--reason is required/);
  assert.equal((await cli('users', 'suspend', 'grace@example.com', '--reason', 'abuse report #12')).code, 0);
  assert.equal(await sessionResolves(grace.token), false);
  assert.equal((await cli('users', 'unsuspend', 'grace@example.com')).code, 0);
  assert.equal(await sessionResolves(grace.token), false, 'unsuspending does not revive old sessions');

  const audit = JSON.parse((await cli('audit', '--json')).output) as Array<{ actor: string; action: string; details: Record<string, unknown> }>;
  assert.deepEqual(audit.slice(0, 3).map((entry) => entry.action), ['user.unsuspend', 'user.suspend', 'user.role.set']);
  assert.ok(audit.every((entry) => entry.actor.startsWith('cli:')));
  assert.equal(audit[1]!.details.reason, 'abuse report #12');
});

test('set-plan explains that billing is off when Paystack is not configured', async () => {
  await assert.rejects(cli('users', 'set-plan', 'grace@example.com', 'PRO', '--reason', 'beta tester'), /Billing is off/);
  await assert.rejects(cli('users', 'set-plan', 'grace@example.com', 'GOLD', '--reason', 'x'), /FREE or PRO/);
});

test('set-plan comps a user to Pro when billing is on, and is audited', async (t) => {
  Object.assign(process.env, { PAYSTACK_SECRET_KEY: 'sk_test_x', PAYSTACK_PRO_PLAN_CODE: 'PLN_x', PAYSTACK_PRO_AMOUNT_KOBO: '500000' });
  t.after(() => { delete process.env.PAYSTACK_SECRET_KEY; delete process.env.PAYSTACK_PRO_PLAN_CODE; delete process.env.PAYSTACK_PRO_AMOUNT_KOBO; });
  assert.equal((await cli('users', 'set-plan', 'grace@example.com', 'pro', '--reason', 'beta tester')).code, 0);
  const store = new SqliteStore();
  const { BillingService, billingConfigFromEnv } = await import('../packages/billing/src/billing-service.ts');
  try { assert.equal(await new BillingService(store, billingConfigFromEnv()).plan(grace.userId, (await store.queryOne<{ tenantId: string }>('SELECT tenant_id AS "tenantId" FROM users WHERE id=$1', [grace.userId]))!.tenantId), 'PRO'); }
  finally { store.close(); }
  const audit = JSON.parse((await cli('audit', '--limit', '1', '--json')).output);
  assert.equal(audit[0].action, 'user.plan.set');
  assert.deepEqual(audit[0].details, { plan: 'PRO', reason: 'beta tester' });
});

test('export writes an owner-only file and never overwrites', async () => {
  const file = join(directory, 'grace-export.json');
  assert.equal((await cli('users', 'export', 'grace@example.com', '--out', file)).code, 0);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const exported = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(JSON.stringify(exported).includes('grace@example.com'));
  assert.ok(!JSON.stringify(exported).includes('password_hash'));
  writeFileSync(join(directory, 'taken.json'), '{}');
  await assert.rejects(cli('users', 'export', 'grace@example.com', '--out', join(directory, 'taken.json')), /already exists/);
});

test('delete needs the email repeated, refuses admins, and removes the user', async () => {
  await assert.rejects(cli('users', 'delete', 'grace@example.com'), /Repeat the user's email/);
  await assert.rejects(cli('users', 'delete', 'grace@example.com', '--confirm', 'ada@example.com'), /Repeat the user's email/);
  await assert.rejects(cli('users', 'delete', 'ada@example.com', '--confirm', 'ada@example.com'), /Demote this admin/);
  assert.equal((await cli('users', 'delete', 'grace@example.com', '--confirm', 'GRACE@example.com')).code, 0);
  await assert.rejects(cli('users', 'show', 'grace@example.com'), /No user matches/);
  const audit = JSON.parse((await cli('audit', '--limit', '1', '--json')).output);
  assert.equal(audit[0].action, 'user.delete');
  assert.equal(audit[0].targetUserId, grace.userId, 'the trail survives the deletion');
});

test('usage and unknown commands', async () => {
  assert.equal((await cli()).code, 2);
  assert.equal((await cli('--help')).code, 0);
  await assert.rejects(cli('users', 'frobnicate', 'ada@example.com'), /Unknown command/);
  assert.match((await cli('sources', 'health')).output, /No job sources configured|name/);
});

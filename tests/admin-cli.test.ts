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

test('the only admin can become superadmin; the last superadmin cannot step down; admins list shows both', async () => {
  assert.equal((await cli('users', 'role', 'ada@example.com', 'superadmin')).code, 0);
  assert.equal((await cli('users', 'role', 'grace@example.com', 'admin')).code, 0);
  await assert.rejects(cli('users', 'role', 'ada@example.com', 'ADMIN'), /last active superadmin/);
  await assert.rejects(cli('users', 'suspend', 'ada@example.com', '--reason', 'x'), /last active superadmin/);
  await assert.rejects(cli('users', 'delete', 'ada@example.com', '--confirm', 'ada@example.com'), /Demote this admin/);
  const admins = JSON.parse((await cli('admins', 'list', '--json')).output) as Array<{ email: string; role: string }>;
  assert.deepEqual(admins.map(({ email, role }) => [email, role]), [['ada@example.com', 'SUPERADMIN'], ['grace@example.com', 'ADMIN']]);
  assert.equal((await cli('users', 'role', 'grace@example.com', 'USER')).code, 0, 'an admin can go while a superadmin remains');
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

test('applications: mark a collected job applied by URL, an outside job with --title/--company, and an application failed by id', async () => {
  const ada = await seedUser('marker@example.com');
  const store = new SqliteStore();
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO job_sources (id,name,feed_url,permission_basis,terms_url,terms_reviewed_at,attribution,allowed_hosts_json,enabled,created_at,updated_at)
    VALUES ('greenhouse-acme','Acme','https://example.com/f','Public API','https://example.com/t',$1,'Acme','["example.com"]',1,$1,$1)`, [now]);
  await store.execute(`INSERT INTO jobs (id,source_id,external_id,title,company,apply_url,source_url,first_seen_at,last_seen_at,content_hash)
    VALUES ('job-1','greenhouse-acme','1','Backend Engineer','Acme','https://job-boards.greenhouse.io/acme/jobs/1','https://job-boards.greenhouse.io/acme/jobs/1',$1,$1,'h')`, [now]);
  store.close();

  assert.match((await cli('applications', 'mark', 'marker@example.com', 'https://job-boards.greenhouse.io/acme/jobs/1/', 'applied')).output,
    /Recorded "Backend Engineer" at Acme as applied/);
  await assert.rejects(cli('applications', 'mark', 'marker@example.com', 'https://elsewhere.example/jobs/9', 'applied'), /Add --title and --company/);
  assert.equal((await cli('applications', 'mark', 'marker@example.com', 'https://elsewhere.example/jobs/9', 'applied', '--title', 'Designer', '--company', 'Globex')).code, 0);
  await assert.rejects(cli('applications', 'mark', 'marker@example.com', 'https://x.example', 'maybe'), /applied or failed/);

  const listed = JSON.parse((await cli('applications', 'list', 'marker@example.com', '--json')).output) as Array<{ id: string; jobTitle: string; status: string }>;
  assert.deepEqual(listed.map((item) => [item.jobTitle, item.status]).sort(), [['Backend Engineer', 'SUBMITTED'], ['Designer', 'SUBMITTED']]);
  const backend = listed.find((item) => item.jobTitle === 'Backend Engineer')!;
  // Marking the same job again updates it rather than creating a second application.
  assert.match((await cli('applications', 'mark', 'marker@example.com', backend.id, 'failed')).output, /Updated "Backend Engineer" at Acme as failed/);
  assert.equal(JSON.parse((await cli('applications', 'list', 'marker@example.com', '--json')).output).length, 2);

  const check = new SqliteStore();
  const saved = await check.queryOne<{ status: string }>('SELECT status FROM saved_jobs WHERE user_id = $1 AND job_id = $2', [ada.userId, 'job-1']);
  check.close();
  assert.equal(saved?.status, 'APPLIED', 'the collected job shows as applied on the jobs list');
  const audit = JSON.parse((await cli('audit', '--limit', '1', '--json')).output);
  assert.equal(audit[0].action, 'application.mark');
});

test('matches: totals per user as text or JSON, and the window is checked', async () => {
  const text = (await cli('matches')).output;
  assert.match(text, /Last 7 days · \d+ users/);
  const report = JSON.parse((await cli('matches', '--days', '30', '--json')).output);
  assert.equal(report.days, 30);
  assert.equal(report.distribution.length, 5);
  await assert.rejects(cli('matches', '--days', '91'), /1 to 90/);
});

test('sources suggestions: list the boards behind pasted links, approve one that needs review, reject a site; both audited', async () => {
  const { SourceSuggestions } = await import('../packages/persistence/src/source-suggestions.ts');
  const store = new SqliteStore();
  try {
    const suggestions = new SourceSuggestions(store);
    await suggestions.suggest('https://acme.recruitee.com/o/engineer');
    await suggestions.suggest('https://careers.example.org/jobs/1');
    store.db.prepare("UPDATE job_source_suggestions SET status='NEEDS_REVIEW', next_check_at=NULL WHERE key='recruitee::acme'").run();
  } finally { store.close(); }

  const listed = await cli('sources', 'suggestions');
  assert.equal(listed.code, 0);
  assert.match(listed.output, /Suggested sources: NEEDS_REVIEW 2/);
  assert.match(listed.output, /recruitee::acme/);
  await assert.rejects(cli('sources', 'suggestions', '--status', 'nope'), /--status must be one of/);

  const approved = await cli('sources', 'approve', 'recruitee::acme', '--reason', 'read their terms');
  assert.match(approved.output, /approved\. The collector checks it/);
  await assert.rejects(cli('sources', 'approve', 'host:careers.example.org'), /no job board JobPilot can read/);
  const rejected = await cli('sources', 'reject', 'host:careers.example.org', '--reason', 'agency reposts');
  assert.match(rejected.output, /host:careers\.example\.org rejected\./);

  const json = JSON.parse((await cli('sources', 'suggestions', '--json')).output) as { counts: Record<string, number> };
  assert.deepEqual(json.counts, { APPROVED: 1, REJECTED: 1 });
  const audit = (await cli('audit', '--json')).output;
  assert.match(audit, /source\.suggestion\.approve/);
  assert.match(audit, /source\.suggestion\.reject/);
});

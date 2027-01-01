/** Made-up queue, applications and form fills for one user, written straight to the test database. */
import { randomUUID } from 'node:crypto';
import type { TestDb } from './test-db.ts';

export const LONG_TITLE = `Senior Staff Software Engineer, Payments Infrastructure and Settlement Reliability (${'Remote, EMEA or Africa; '.repeat(5)})`;

export async function seedDashboard(db: TestDb, email: string, rows = { queue: 45, applications: 25, fills: 23 }): Promise<void> {
  const user = (await db.get('SELECT id, tenant_id AS tenant FROM users WHERE email = ?', email)) as { id: string; tenant: string };
  const insert = (table: string, row: Record<string, string | number | null>) => db.run(
    `INSERT INTO ${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`, ...Object.values(row));
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000 - 60_000).toISOString();
  const now = daysAgo(0);
  const session = async (host: string) => {
    const id = randomUUID();
    await insert('instant_apply_sessions', { id, user_id: user.id, tenant_id: user.tenant, source_url: `https://${host}/job`, source_host: host, consent_policy_version: '1',
      process_consent_at: now, status: 'EXTRACTED', created_at: now, updated_at: now });
    return id;
  };
  await insert('job_sources', { id: 'seed', name: 'Seed', feed_url: 'https://example.com', permission_basis: 'test', attribution: 'Seed', allowed_hosts_json: '[]', created_at: now, updated_at: now });
  for (let i = 0; i < rows.queue; i++) {
    const status = (['READY', 'QUEUED', 'QUEUED', 'FAILED', 'APPROVED'] as const)[i % 5]!;
    await insert('jobs', { id: `job-${i}`, source_id: 'seed', external_id: String(i), title: i === 0 ? LONG_TITLE : `Backend Engineer ${i}`, company: `Company ${i}`,
      apply_url: i === 5 ? 'https://acme.wd1.myworkdayjobs.com/x' : `https://jobs.example.com/${i}`, source_url: `https://jobs.example.com/${i}`, first_seen_at: now, last_seen_at: now, content_hash: String(i) });
    await insert('application_queue', { id: randomUUID(), user_id: user.id, tenant_id: user.tenant, job_id: `job-${i}`, status, score: 10 - (i % 4),
      session_id: status === 'READY' || status === 'APPROVED' ? await session('jobs.example.com') : null, prepared_by: status === 'READY' ? 'PIPELINE' : null, created_at: now, updated_at: now });
  }
  const states = ['DRAFT', 'READY', 'SUBMITTED', 'SUBMISSION_UNKNOWN', 'FAILED', 'CANCELLED'];
  for (let i = 0; i < rows.applications; i++) {
    await insert('applications', { id: randomUUID(), user_id: user.id, tenant_id: user.tenant, job_title: i === 0 ? LONG_TITLE : `Product Designer ${i}`, company_name: `Studio ${i}`,
      status: states[i % states.length]!, created_at: daysAgo(i), updated_at: daysAgo(i) });
  }
  const results = ['NEEDS_USER_INPUT', 'READY_FOR_REVIEW', 'SUBMISSION_UNKNOWN', 'BLOCKED', 'FAILED', 'SUBMITTED', 'RUNNING'];
  for (let i = 0; i < rows.fills; i++) {
    const status = results[i % results.length]!;
    const submit = status === 'SUBMITTED' || status === 'SUBMISSION_UNKNOWN';
    const host = `careers-${i % 12}.example.com`;
    await insert('prefill_rehearsals', { id: randomUUID(), session_id: await session(host), user_id: user.id, tenant_id: user.tenant, idempotency_key: randomUUID(), form_url: `https://${host}/apply`,
      adapter_id: 'lever-rehearsal', mode: submit ? 'SUBMIT' : 'REHEARSAL', consent_scope: 'PREFILL_REHEARSAL_NO_SUBMIT', consented_at: now, submit_consented_at: submit ? now : null,
      status, submitted: status === 'SUBMITTED' ? 1 : 0, report_json: '[]', created_at: daysAgo(i), updated_at: daysAgo(i) });
  }
}

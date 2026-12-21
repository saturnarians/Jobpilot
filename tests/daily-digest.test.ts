import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { DailyDigest, digestEnabled, setDigestEnabled } from '../packages/email/src/daily-digest.ts';
import { renderAccountEmail, type AccountEmail } from '../packages/email/src/templates.ts';
import type { EmailSender } from '../packages/email/src/email-sender.ts';

test('the daily email: verified users with something new, at most once a day, retried after a failure, and can be turned off', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const auth = new AuthService(store);
    const ada = await auth.register('ada@example.test', 'correct-horse-battery-60');
    const unverified = await auth.register('ben@example.test', 'correct-horse-battery-61');
    const idle = await auth.register('cy@example.test', 'correct-horse-battery-62');
    store.db.prepare('UPDATE users SET email_verified_at = ? WHERE id IN (?, ?)').run('2026-12-01T00:00:00.000Z', ada.userId, idle.userId);
    store.db.prepare(`INSERT INTO job_sources (id, name, feed_url, permission_basis, attribution, allowed_hosts_json, created_at, updated_at) VALUES ('s','S','https://x.test','t','S','[]','x','x')`).run();
    const queue = (user: { userId: string; tenantId: string }, job: string, at: string) => {
      store.db.prepare(`INSERT OR IGNORE INTO jobs (id, source_id, external_id, title, company, description, apply_url, source_url, first_seen_at, last_seen_at, content_hash) VALUES (?, 's', ?, 'T', 'C', 'D', 'https://x.test/a', 'https://x.test', ?, ?, ?)`).run(job, job, at, at, job);
      store.db.prepare(`INSERT INTO application_queue (id, user_id, tenant_id, job_id, status, score, created_at, updated_at) VALUES (?, ?, ?, ?, 'QUEUED', 8, ?, ?)`).run(`${user.userId}-${job}`, user.userId, user.tenantId, job, at, at);
    };
    const sent: AccountEmail[] = [];
    let failNext = false;
    const sender: EmailSender = { kind: 'smtp', async send(email) { if (failNext) { failNext = false; throw new Error('down'); } sent.push(email); } };
    const digest = new DailyDigest(store, sender, 'https://jobpilot.test/');

    queue(ada, 'j1', '2026-12-20T09:00:00.000Z');
    queue(ada, 'j2', '2026-12-20T10:00:00.000Z');
    queue(unverified, 'j1', '2026-12-20T09:00:00.000Z');
    failNext = true;
    assert.deepEqual(await digest.sendDue(new Date('2026-12-20T12:00:00.000Z')), { sent: 0, failed: 1 });
    assert.deepEqual(await digest.sendDue(new Date('2026-12-20T13:00:00.000Z')), { sent: 1, failed: 0 }, 'retried on the next sweep');
    assert.deepEqual(sent, [{ template: 'jobpilot-daily-digest', to: 'ada@example.test', link: 'https://jobpilot.test/queue', settingsLink: 'https://jobpilot.test/automation', matches: 2, forms: 0 }]);

    queue(ada, 'j3', '2026-12-20T15:00:00.000Z');
    assert.equal((await digest.sendDue(new Date('2026-12-20T18:00:00.000Z'))).sent, 0, 'not twice in one day');
    await digest.sendDue(new Date('2026-12-21T13:30:00.000Z'));
    assert.equal(sent.at(-1)!.template === 'jobpilot-daily-digest' && (sent.at(-1) as { matches: number }).matches, 1, 'only what is new since the last email');
    assert.equal((await digest.sendDue(new Date('2026-12-22T14:00:00.000Z'))).sent, 0, 'nothing new, no email');

    assert.equal(await digestEnabled(store, ada.userId), true);
    await setDigestEnabled(store, ada.userId, false);
    queue(ada, 'j4', '2026-12-23T09:00:00.000Z');
    assert.equal((await digest.sendDue(new Date('2026-12-23T14:00:00.000Z'))).sent, 0, 'turned off');
    assert.equal(sent.length, 2);
  } finally { store.close(); }
});

test('the daily email names counts only, and links to the queue and the setting', () => {
  const email = renderAccountEmail({ template: 'jobpilot-daily-digest', to: 'a@example.test', link: 'https://j.test/queue', settingsLink: 'https://j.test/automation', matches: 3, forms: 1 });
  assert.equal(email.subject, '3 new matches and 1 form ready for you on JobPilot');
  assert.match(email.text, /Open my queue: https:\/\/j\.test\/queue/);
  assert.match(email.text, /https:\/\/j\.test\/automation/);
  assert.equal(renderAccountEmail({ template: 'jobpilot-daily-digest', to: 'a@example.test', link: 'l', settingsLink: 's', matches: 0, forms: 2 }).subject, '2 forms ready for you on JobPilot');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { SecretBox } from '../packages/security/src/secret-box.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { ApplicationAnswersService, rotateAnswerEncryption } from '../packages/application-answers/src/answers-service.ts';
import { keyId } from '../packages/security/src/secret-box.ts';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { autopilotFlagsFromEnv, type AutopilotFlags } from '../packages/browser-prefill/src/autopilot.ts';
import {
  PREFILL_CONSENT_SCOPE, classifySubmission, runPrefillRehearsal, type BrowserSession, type ChallengeState, type PrefillAdapterId, type RehearsalInput,
} from '../packages/browser-prefill/src/prefill-rehearsal.ts';

test('SecretBox round-trips, binds to its context, and rejects tampering and bad keys', () => {
  const box = new SecretBox(randomBytes(32));
  const sealed = box.encrypt('Prefer not to say', 'answer:u1:t1:EEO_GENDER');
  assert.ok(SecretBox.isEncrypted(sealed));
  assert.doesNotMatch(sealed, /Prefer/);
  assert.equal(box.decrypt(sealed, 'answer:u1:t1:EEO_GENDER'), 'Prefer not to say');
  assert.throws(() => box.decrypt(sealed, 'answer:u2:t1:EEO_GENDER'));
  const { kid, data } = SecretBox.parse(sealed); data[data.length - 1] ^= 1;
  assert.throws(() => box.decrypt(`enc:v1:${kid}:${data.toString('base64')}`, 'answer:u1:t1:EEO_GENDER'));
  assert.throws(() => new SecretBox(randomBytes(16)));
  assert.equal(SecretBox.fromEnv({}), null);
  assert.equal(SecretBox.fromEnv({ JOBPILOT_DATA_ENCRYPTION_KEY: 'short' }), null);
  assert.ok(SecretBox.fromEnv({ JOBPILOT_DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') }));
});

test('sensitive defaults stay off without an encryption key', () => {
  assert.equal(autopilotFlagsFromEnv({ JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS: 'true' }).sensitiveDefaults, false);
  assert.equal(autopilotFlagsFromEnv({ JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS: 'true', JOBPILOT_DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') }).sensitiveDefaults, true);
});

async function users() {
  const store = new SqliteStore(':memory:');
  const auth = new AuthService(store);
  return { store, a: await auth.register('sec-a@example.com', 'correct-horse-battery-42'), b: await auth.register('sec-b@example.com', 'correct-horse-battery-43') };
}

test('EEO and other category answers are encrypted at rest and unreadable with another key', async () => {
  const { store, a } = await users();
  try {
    const box = new SecretBox(randomBytes(32));
    const service = new ApplicationAnswersService(store, box);
    await service.save(a.userId, a.tenantId, { category: 'EEO_GENDER', answer: 'Prefer not to say' });
    await service.save(a.userId, a.tenantId, { question: 'How did you hear about this job?', answer: 'LinkedIn' });
    const rows = await store.query<{ answer: string; category: string | null }>('SELECT answer,category FROM application_answers');
    assert.ok(rows.find((row) => row.category === 'EEO_GENDER')!.answer.startsWith('enc:v1:'));
    assert.equal(rows.find((row) => !row.category)!.answer, 'LinkedIn');
    assert.ok((await service.list(a.userId, a.tenantId)).some((item) => item.answer === 'Prefer not to say'));
    const rotated = await new ApplicationAnswersService(store, new SecretBox(randomBytes(32))).forPlanning(a.userId, a.tenantId);
    assert.deepEqual(rotated.map((item) => item.answer), ['LinkedIn']);
  } finally { store.close(); }
});

test('key rotation: the previous key still decrypts, the script re-encrypts everything, and a missing key is reported', async () => {
  const { store, a, b } = await users();
  try {
    const oldKey = randomBytes(32); const newKey = randomBytes(32);
    const oldBox = new SecretBox(oldKey);
    const oldService = new ApplicationAnswersService(store, oldBox);
    await oldService.save(a.userId, a.tenantId, { category: 'EEO_GENDER', answer: 'Female' });
    await oldService.save(b.userId, b.tenantId, { category: 'SALARY', answer: '900000' });
    const rotating = new SecretBox(newKey, [oldKey]);
    assert.equal(rotating.currentKeyId, keyId(newKey));
    // During the rotation window both keys are loaded, so users keep working.
    assert.equal((await new ApplicationAnswersService(store, rotating).forPlanning(a.userId, a.tenantId))[0].answer, 'Female');
    assert.deepEqual(await rotateAnswerEncryption(store, rotating, { dryRun: true }), { total: 2, alreadyCurrent: 0, rotated: 2, unreadable: 0, plaintext: 0 });
    assert.equal((await rotateAnswerEncryption(store, rotating)).rotated, 2);
    assert.equal((await rotateAnswerEncryption(store, rotating)).alreadyCurrent, 2); // safe to re-run
    // After rotation the old key can be retired.
    const newOnly = new ApplicationAnswersService(store, new SecretBox(newKey));
    assert.equal((await newOnly.forPlanning(b.userId, b.tenantId))[0].answer, '900000');
    // Rotating with a box that has neither key reports unreadable values instead of losing them.
    const lost = await rotateAnswerEncryption(store, new SecretBox(randomBytes(32)));
    assert.equal(lost.unreadable, 2);
    assert.equal((await newOnly.forPlanning(a.userId, a.tenantId))[0].answer, 'Female');
  } finally { store.close(); }
});

test('JobPilot has no place to keep external logins or session cookies', async () => {
  const { store } = await users();
  try {
    const tables = (await store.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")).map((row) => row.name);
    assert.ok(!tables.some((name) => /credential|cookie|external_login/i.test(name)), tables.join(','));
  } finally { store.close(); }
  const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? sources(join(dir, entry.name)) : /\.(ts|sql)$/.test(entry.name) ? [join(dir, entry.name)] : []);
  for (const file of [...sources('packages'), ...sources('apps/api/src')]) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /ats_credentials|password_encrypted|session_cookie/i, file);
  }
});

// ---------------------------------------------------------------------------------------------------

const LEVER = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const FLAGS: AutopilotFlags = { reuseAnswers: false, sensitiveDefaults: false, submit: false, submitAdapters: new Set() };
function scripted(states: ChallengeState[]) {
  const log: string[] = [];
  let index = 0;
  const values = new Map<string, string>();
  const session: BrowserSession = {
    open: async (url) => ({ finalUrl: url }),
    detectChallenge: async () => states[Math.min(index++, states.length - 1)],
    listFields: async () => [{ ref: '0', label: 'Email', kind: 'email', required: true, currentValue: '' }],
    fill: async (ref, value) => { values.set(ref, value); }, selectOption: async () => undefined, upload: async () => undefined,
    readValue: async (ref) => values.get(ref) ?? '',
    screenshot: async () => new Uint8Array([1]), close: async () => undefined,
  };
  return { session, log };
}
const input = (extra: Partial<RehearsalInput> = {}): RehearsalInput => ({
  userId: 'u1', sessionId: 's1', jobUrl: LEVER, flags: FLAGS, facts: [{ key: 'email', value: 'ada@example.com', verified: true }],
  consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: new Date().toISOString() },
  enabledAdapters: new Set<PrefillAdapterId>(['lever-rehearsal']), ...extra,
});

test('a sign-in page stops the server run and points the user to the extension in their own Chrome', async () => {
  const run = await runPrefillRehearsal(input(), async () => scripted(['LOGIN_REQUIRED']).session);
  assert.equal(run.status, 'BLOCKED');
  assert.match(run.reason, /your own Chrome and use the JobPilot extension/);
  assert.deepEqual(run.fields, []);
});

test('in a visible dev browser the run waits for the person to clear a check, then continues', async () => {
  const solved = scripted(['VISIBLE_CHALLENGE', 'NONE']);
  const run = await runPrefillRehearsal(input({ humanChallengeWaitMs: 10_000 }), async () => solved.session);
  assert.equal(run.status, 'READY_FOR_REVIEW');
  const immediate = scripted(['VISIBLE_CHALLENGE']);
  assert.equal((await runPrefillRehearsal(input(), async () => immediate.session)).status, 'BLOCKED'); // default: hand over at once
});

test('real Greenhouse confirmation pages are recognized; Lever /thanks and its text are too; custom pages fall to manual', () => {
  // Captured from public job-boards.greenhouse.io/<board>/jobs/<id>/confirmation pages (2026-12-04).
  const form = 'https://job-boards.greenhouse.io/acme/jobs/4676681007';
  for (const text of [
    'Thank you for applying.\nYour application has been received. If your skillset aligns with our needs, someone will reach out.',
    'Thank you for applying! This is confirmation that your application has been received.',
    "Thank you for applying.\nWe received your application! If there is a potential fit, a member of our Talent team will be following up with you shortly.",
  ]) assert.equal(classifySubmission({ finalUrl: `${form}/confirmation`, pageText: text }, form), 'CONFIRMED', text);
  // Some boards customise the text so only the sign-in prompt shows; the /confirmation URL still confirms.
  assert.equal(classifySubmission({ finalUrl: `${form}/confirmation`, pageText: 'Sign in to MyGreenhouse to keep tabs on your application' }, form), 'CONFIRMED');
  assert.equal(classifySubmission({ finalUrl: `${LEVER}/thanks`, pageText: '' }, `${LEVER}/apply`), 'CONFIRMED');
  assert.equal(classifySubmission({ finalUrl: `${LEVER}/apply`, pageText: 'Application submitted!' }, `${LEVER}/apply`), 'CONFIRMED');
  // Lever lets employers redirect to their own success page; an unrecognised page is "not yet confirmed".
  assert.equal(classifySubmission({ finalUrl: 'https://careers.acme.example/done', pageText: 'Great!' }, `${LEVER}/apply`), 'UNKNOWN');
});

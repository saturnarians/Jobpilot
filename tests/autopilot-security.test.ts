import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { SecretBox } from '../packages/security/src/secret-box.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { ApplicationAnswersService } from '../packages/browser-prefill/src/answers-service.ts';
import { AtsCredentialService, CredentialError } from '../packages/browser-prefill/src/credentials-service.ts';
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
  const raw = Buffer.from(sealed.slice('enc:v1:'.length), 'base64'); raw[raw.length - 1] ^= 1;
  assert.throws(() => box.decrypt(`enc:v1:${raw.toString('base64')}`, 'answer:u1:t1:EEO_GENDER'));
  assert.throws(() => new SecretBox(randomBytes(16)));
  assert.equal(SecretBox.fromEnv({}), null);
  assert.equal(SecretBox.fromEnv({ JOBPILOT_DATA_ENCRYPTION_KEY: 'short' }), null);
  assert.ok(SecretBox.fromEnv({ JOBPILOT_DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') }));
});

test('sensitive defaults and stored logins stay off without an encryption key', () => {
  const env = { JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS: 'true', JOBPILOT_AUTOPILOT_ATS_LOGIN: 'true' };
  assert.deepEqual([autopilotFlagsFromEnv(env).sensitiveDefaults, autopilotFlagsFromEnv(env).atsLogin], [false, false]);
  const keyed = autopilotFlagsFromEnv({ ...env, JOBPILOT_DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64') });
  assert.deepEqual([keyed.sensitiveDefaults, keyed.atsLogin], [true, true]);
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

test('stored logins are encrypted, masked, tenant-scoped and need a key', async () => {
  const { store, a, b } = await users();
  try {
    await assert.rejects(new AtsCredentialService(store, null).save(a.userId, a.tenantId, { host: 'acme.myworkdayjobs.com', username: 'ada@example.com', password: 'pw' }),
      (error: CredentialError) => error.code === 'NOT_CONFIGURED');
    const service = new AtsCredentialService(store, new SecretBox(randomBytes(32)));
    await assert.rejects(service.save(a.userId, a.tenantId, { host: 'not a host', username: 'x', password: 'y' }), (error: CredentialError) => error.code === 'VALIDATION');
    const saved = await service.save(a.userId, a.tenantId, { host: 'ACME.myworkdayjobs.com', username: 'ada@example.com', password: 'correct horse' });
    assert.equal(saved.host, 'acme.myworkdayjobs.com');
    assert.equal(saved.username, 'ad***m');
    const row = await store.queryOne<{ u: string; p: string }>('SELECT username_encrypted AS u,password_encrypted AS p FROM ats_credentials');
    assert.doesNotMatch(`${row!.u}${row!.p}`, /ada@example|correct horse/);
    assert.deepEqual(await service.forHost(a.userId, a.tenantId, 'acme.myworkdayjobs.com'), { username: 'ada@example.com', password: 'correct horse' });
    assert.equal(await service.forHost(b.userId, b.tenantId, 'acme.myworkdayjobs.com'), null);
    assert.ok(!JSON.stringify(await service.list(a.userId, a.tenantId)).includes('correct horse'));
    await assert.rejects(service.delete(b.userId, b.tenantId, saved.id), (error: CredentialError) => error.code === 'NOT_FOUND');
  } finally { store.close(); }
});

// ---------------------------------------------------------------------------------------------------

const LEVER = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const FLAGS: AutopilotFlags = { reuseAnswers: false, sensitiveDefaults: false, submit: false, submitAdapters: new Set(), atsLogin: true };
function scripted(states: ChallengeState[], loginWorks = true) {
  const log: string[] = [];
  let index = 0;
  const values = new Map<string, string>();
  const session: BrowserSession = {
    open: async (url) => ({ finalUrl: url }),
    detectChallenge: async () => states[Math.min(index++, states.length - 1)],
    listFields: async () => [{ ref: '0', label: 'Email', kind: 'email', required: true, currentValue: '' }],
    fill: async (ref, value) => { values.set(ref, value); }, selectOption: async () => undefined, upload: async () => undefined,
    readValue: async (ref) => values.get(ref) ?? '',
    login: async (username, password) => { log.push(`login ${username}:${password.length}`); if (!loginWorks) throw new Error('bad'); },
    screenshot: async () => new Uint8Array([1]), close: async () => undefined,
  };
  return { session, log };
}
const input = (extra: Partial<RehearsalInput> = {}): RehearsalInput => ({
  userId: 'u1', sessionId: 's1', jobUrl: LEVER, flags: FLAGS, facts: [{ key: 'email', value: 'ada@example.com', verified: true }],
  consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: new Date().toISOString() },
  enabledAdapters: new Set<PrefillAdapterId>(['lever-rehearsal']),
  loginFor: async (host) => host === 'jobs.lever.co' ? { username: 'ada@example.com', password: 'secret-pass' } : null, ...extra,
});

test('a stored login is used on a sign-in wall only when the flag is on, and a failed login stops the run', async () => {
  const ok = scripted(['LOGIN_REQUIRED', 'NONE']);
  const run = await runPrefillRehearsal(input(), async () => ok.session);
  assert.equal(run.status, 'READY_FOR_REVIEW');
  assert.deepEqual(ok.log, ['login ada@example.com:11']);
  assert.ok(!JSON.stringify(run).includes('secret-pass'), 'the password never appears in the result');
  const off = scripted(['LOGIN_REQUIRED']);
  assert.equal((await runPrefillRehearsal(input({ flags: { ...FLAGS, atsLogin: false } }), async () => off.session)).status, 'BLOCKED');
  assert.deepEqual(off.log, []);
  const bad = scripted(['LOGIN_REQUIRED', 'LOGIN_REQUIRED'], false);
  const failed = await runPrefillRehearsal(input(), async () => bad.session);
  assert.equal(failed.status, 'BLOCKED');
  assert.match(failed.reason, /stored login did not work/);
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

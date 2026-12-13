import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { matchFact, planFields, type FormField } from '../packages/browser-prefill/src/field-plan.ts';
import {
  PREFILL_CONSENT_SCOPE, enabledPrefillAdapters, resolveAtsTarget, runPrefillRehearsal, summarizeForAudit, validatePrefillConsent,
  type BrowserSession, type PrefillAdapterId, type RehearsalInput,
} from '../packages/browser-prefill/src/prefill-rehearsal.ts';

const field = (ref: string, label: string, extra: Partial<FormField> = {}): FormField => ({ ref, label, kind: 'text', required: false, currentValue: '', ...extra });
const facts = [
  { key: 'email', value: 'ada@example.com', verified: true },
  { key: 'full name', value: 'Ada Lovelace', verified: true },
  { key: 'first name', value: 'Ada', verified: true },
  { key: 'phone', value: '+234 800 000 0000', verified: false },
  { key: 'linkedin', value: 'https://linkedin.com/in/ada', verified: true },
  { key: 'country', value: 'Nigeria', verified: true },
];

test('label matching agrees with the extension click-to-fill rules', () => {
  const sandbox: Record<string, unknown> = {};
  runInNewContext(readFileSync('apps/extension/fill-form.js', 'utf8'), sandbox);
  const extensionMatch = sandbox.jobpilotMatch as (label: string, fields: Array<{ key: string }>) => { key: string } | null;
  const labels = ['First name', 'Email address', 'Company phone', 'LinkedIn Profile', 'linkedinUrl', 'Referee email', 'Full name', 'Name', 'Country of residence', 'Confirm email',
    // Real Greenhouse labels (live eval 2026-12-06): label + autocomplete token + name attribute.
    'First Name* First Name given-name first_name', 'Last Name* Last Name family-name last_name', 'Reference given name', 'Family member name', 'Legal Name Type here... _systemfield_name', 'Legal first name'];
  for (const label of labels) assert.equal(matchFact(label, facts)?.key ?? null, extensionMatch(label, facts)?.key ?? null, label);
});

test('plan fills confirmed facts, never sensitive questions, passwords, declarations or unconfirmed facts', () => {
  const plan = planFields([
    field('0', 'First name', { required: true }),
    field('1', 'Email', { kind: 'email', required: true }),
    field('2', 'Phone', { kind: 'tel' }),
    field('3', 'Do you require visa sponsorship?', { required: true }),
    field('4', 'Password', { kind: 'password' }),
    field('5', 'I confirm the information is accurate', { kind: 'checkbox', required: true }),
    field('6', 'Resume/CV', { kind: 'file', required: true }),
    field('7', 'Cover letter', { kind: 'textarea' }),
    field('8', 'Country', { kind: 'select', options: [{ value: 'NG', text: 'Nigeria' }, { value: 'GH', text: 'Ghana' }] }),
    field('9', 'Website', { currentValue: 'https://already.example' }),
    field('10', 'Favourite colour'),
  ], facts, { coverLetter: 'Approved letter text.', resumePath: '/private/cv.pdf' });
  const by = Object.fromEntries(plan.map((item) => [item.ref, item]));
  assert.equal(by['0'].value, 'Ada');
  assert.equal(by['1'].value, 'ada@example.com');
  assert.equal(by['2'].status, 'NEEDS_USER_INPUT'); // unconfirmed fact
  assert.equal(by['3'].status, 'NEEDS_USER_INPUT'); // sensitive
  assert.equal(by['4'].status, 'NOT_SUPPORTED');
  assert.equal(by['5'].status, 'NEEDS_USER_INPUT'); // required declaration
  assert.deepEqual([by['6'].action, by['6'].value], ['UPLOAD', '/private/cv.pdf']);
  assert.equal(by['7'].value, 'Approved letter text.');
  assert.deepEqual([by['8'].action, by['8'].value], ['SELECT', 'NG']);
  assert.equal(by['9'].status, 'ALREADY_FILLED');
  assert.equal(by['10'].status, 'SKIPPED');
  const withoutMaterials = planFields([field('6', 'Resume', { kind: 'file', required: true }), field('7', 'Cover letter', { kind: 'textarea', required: true })], facts);
  assert.ok(withoutMaterials.every((item) => item.status === 'NEEDS_USER_INPUT'));
});

test('only public Greenhouse and Lever form URLs are recognized', () => {
  assert.equal(resolveAtsTarget('https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b')?.formUrl, 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/apply');
  assert.equal(resolveAtsTarget('https://job-boards.greenhouse.io/acme/jobs/123456?gh_src=x#app')?.adapterId, 'greenhouse-rehearsal');
  for (const url of ['http://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b', 'https://jobs.lever.co.evil.com/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b',
    'https://user:pw@boards.greenhouse.io/acme/jobs/1', 'https://boards.greenhouse.io:8443/acme/jobs/1', 'https://boards.greenhouse.io/acme', 'https://example.com/jobs/1', 'not a url']) {
    assert.equal(resolveAtsTarget(url), null, url);
  }
  assert.deepEqual([...enabledPrefillAdapters({ JOBPILOT_PREFILL_ADAPTERS: 'lever-rehearsal, manual-web,unknown' })], ['lever-rehearsal']);
  assert.equal(enabledPrefillAdapters({}).size, 0);
});

test('prefill consent is scoped to user, session and the no-submit scope, and expires', () => {
  const now = Date.now();
  const consent = { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: new Date(now).toISOString() } as const;
  assert.equal(validatePrefillConsent(consent, 'u1', 's1', now), true);
  assert.equal(validatePrefillConsent(consent, 'u2', 's1', now), false);
  assert.equal(validatePrefillConsent(consent, 'u1', 's2', now), false);
  assert.equal(validatePrefillConsent({ ...consent, scope: 'SUBMIT' as never }, 'u1', 's1', now), false);
  assert.equal(validatePrefillConsent(consent, 'u1', 's1', now + 31 * 60_000), false);
});

// ---------------------------------------------------------------------------------------------------

class FakeSession implements BrowserSession {
  values = new Map<string, string>();
  closed = false;
  fields: FormField[];
  options: { finalUrl?: string; challenge?: 'NONE' | 'VISIBLE_CHALLENGE' | 'LOGIN_REQUIRED'; mangle?: string; locate?: Record<string, string> };
  constructor(fields: FormField[], options: FakeSession['options'] = {}) { this.fields = fields; this.options = options; }
  async open(url: string) { return { finalUrl: this.options.finalUrl ?? url }; }
  async detectChallenge() { return this.options.challenge ?? 'NONE'; }
  async listFields() { return this.fields; }
  async fill(ref: string, value: string) { this.values.set(ref, ref === this.options.mangle ? value.toUpperCase() : value); }
  async selectOption(ref: string, value: string) { this.values.set(ref, value); }
  async upload(ref: string, path: string) { this.values.set(ref, path.split('/').pop()!); }
  async readValue(ref: string) { return this.values.get(ref) ?? ''; }
  async screenshot() { return new Uint8Array([1, 2, 3]); }
  async close() { this.closed = true; }
  get locateField() { return this.options.locate ? async (key: string) => this.options.locate![key] ?? null : undefined; }
}

const leverUrl = 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const input = (extra: Partial<RehearsalInput> = {}): RehearsalInput => ({
  userId: 'u1', sessionId: 's1', jobUrl: leverUrl, facts,
  consent: { userId: 'u1', sessionId: 's1', scope: PREFILL_CONSENT_SCOPE, consentedAt: new Date().toISOString() },
  enabledAdapters: new Set<PrefillAdapterId>(['lever-rehearsal']), ...extra,
});

test('rehearsal fills, reads back and reports; it never submits and always closes the browser', async () => {
  const session = new FakeSession([field('0', 'Email', { kind: 'email', required: true }), field('1', 'Full name', { required: true }), field('2', 'LinkedIn')], { mangle: '2' });
  const run = await runPrefillRehearsal(input(), async () => session);
  assert.equal(run.submitted, false);
  assert.equal(run.status, 'READY_FOR_REVIEW');
  assert.equal(run.formUrl, `${leverUrl}/apply`);
  assert.deepEqual(run.fields.map((item) => [item.filled, item.verified]), [[true, true], [true, true], [true, false]]);
  assert.equal(run.fields[2].status, 'NEEDS_USER_INPUT'); // value did not stick
  assert.ok(session.closed);
  assert.ok(run.screenshot?.length);
  const audit = JSON.stringify(summarizeForAudit(run));
  assert.doesNotMatch(audit, /ada@example\.com|Ada Lovelace/); // audit carries no values
});

test('rehearsal stops on missing consent, disabled adapter, unsupported URL, redirects and challenges', async () => {
  const never = async (): Promise<BrowserSession> => { throw new Error('should not open a browser'); };
  assert.equal((await runPrefillRehearsal(input({ consent: null }), never)).status, 'BLOCKED');
  assert.equal((await runPrefillRehearsal(input({ enabledAdapters: new Set() }), never)).status, 'BLOCKED');
  assert.equal((await runPrefillRehearsal(input({ jobUrl: 'https://example.com/careers/1' }), never)).status, 'BLOCKED');
  for (const options of [{ finalUrl: 'https://accounts.example.com/login' }, { challenge: 'VISIBLE_CHALLENGE' as const }, { challenge: 'LOGIN_REQUIRED' as const }]) {
    const session = new FakeSession([field('0', 'Email')], options);
    const run = await runPrefillRehearsal(input(), async () => session);
    assert.equal(run.status, 'BLOCKED', JSON.stringify(options));
    assert.equal(session.values.size, 0);
    assert.ok(session.closed);
  }
});

test('required fields the plan cannot fill keep the run in NEEDS_USER_INPUT', async () => {
  const run = await runPrefillRehearsal(input(), async () => new FakeSession([field('0', 'Email', { required: true }), field('1', 'Expected salary', { required: true })]));
  assert.equal(run.status, 'NEEDS_USER_INPUT');
  assert.match(run.reason, /1 required field/);
});

test('AI locator only places a confirmed fact into an unmatched, non-sensitive text field', async () => {
  const fields = [field('0', 'Applicant contact (primary)'), field('1', 'Salary expectations'), field('2', 'Email')];
  const session = new FakeSession(fields, { locate: { 'full name': '0', linkedin: '1', country: '2', phone: '0' } });
  const run = await runPrefillRehearsal(input({ aiLookupLimit: 5 }), async () => session);
  const by = Object.fromEntries(run.fields.map((item) => [item.ref, item]));
  assert.equal(session.values.get('0'), 'Ada Lovelace');
  assert.equal(by['0'].locatedByAi, true);
  assert.equal(session.values.has('1'), false); // sensitive field refused
  assert.equal(session.values.get('2'), 'ada@example.com'); // deterministic match wins over AI
  const noAi = await runPrefillRehearsal(input(), async () => new FakeSession(fields, { locate: { 'full name': '0' } }));
  assert.equal(noAi.fields[0].filled, false);
});

test('a browser error ends as FAILED, says nothing was submitted, and still closes', async () => {
  const session = new FakeSession([field('0', 'Email')]);
  session.listFields = async () => { throw new Error('crash'); };
  const run = await runPrefillRehearsal(input(), async () => session);
  assert.equal(run.status, 'FAILED');
  assert.match(run.reason, /Nothing was submitted/);
  assert.ok(session.closed);
});

test('the browser port exposes no way to click or submit', () => {
  const source = readFileSync('packages/browser-prefill/src/stagehand-session.ts', 'utf8');
  assert.doesNotMatch(source, /\.click\(|\.submit\(|requestSubmit|stagehand!?\.act\(|key(board)?\.press|Enter'/);
});

test('a late Chrome start-up timeout does not end the process, any other unhandled error still does', async () => {
  const { spawnSync } = await import('node:child_process');
  const run = (message: string) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e',
    `const { openStagehandSession } = await import(${JSON.stringify(new URL('../packages/browser-prefill/src/stagehand-session.ts', import.meta.url).href)});
     await openStagehandSession({ executablePath: '/nonexistent/chrome' }).catch(() => {});
     Promise.reject(new Error(${JSON.stringify(message)})); setTimeout(() => process.exit(0), 100);`]).status;
  assert.equal(run('Stagehand initialization timed out after 60000ms'), 0);
  assert.notEqual(run('something else'), 0);
});

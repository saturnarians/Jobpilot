import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// fill-form.js is a classic script injected into pages; load its pure matcher without a DOM.
const source = readFileSync(new URL('../apps/extension/fill-form.js', import.meta.url), 'utf8');
const { jobpilotMatch, jobpilotIsEmbeddedForm, jobpilotIsWorkdayHost } = new Function(`${source}; return { jobpilotMatch, jobpilotIsEmbeddedForm, jobpilotIsWorkdayHost };`)() as {
  jobpilotIsWorkdayHost: (hostname: string) => boolean;
  jobpilotMatch: (label: string, fields: Array<{ key: string; value: string }>) => { key: string; value: string } | null;
  jobpilotIsEmbeddedForm: (src: string, pageOrigin: string) => boolean;
};

const fields = [
  { key: 'full name', value: 'Ada Obi' }, { key: 'name', value: 'Ada Obi' }, { key: 'email', value: 'ada@example.test' },
  { key: 'phone', value: '+234 800 000 0000' }, { key: 'linkedin', value: 'https://linkedin.com/in/ada' },
  { key: 'cover letter', value: 'Dear team…' }, { key: 'cv', value: 'CV text' },
];
const keyFor = (label: string) => jobpilotMatch(label, fields)?.key ?? null;

test('matches labels, placeholders, names and autocomplete tokens to fact keys', () => {
  assert.equal(keyFor('Email address *'), 'email');
  assert.equal(keyFor('Phone number'), 'phone');
  assert.equal(keyFor('LinkedIn profile URL'), 'linkedin');
  assert.equal(keyFor('coverLetter'), 'cover letter', 'camelCase names split into words');
  assert.equal(keyFor('cover_letter_text'), 'cover letter');
  assert.equal(keyFor('CV / Resume'), 'cv');
});

test('the most specific key wins', () => {
  assert.equal(keyFor('Full name'), 'full name');
  assert.equal(keyFor('Your name'), 'full name', 'a bare name box asks for the whole name');
});

test('labels about someone or something else are left alone', () => {
  assert.equal(keyFor('First name'), null);
  assert.equal(keyFor('Last name'), null);
  assert.equal(keyFor('Company name'), null);
  assert.equal(keyFor('Referee email'), null);
  assert.equal(keyFor('Confirm email'), null);
  assert.equal(keyFor('Emergency contact phone'), null);
  assert.equal(keyFor('Salary expectation'), null, 'no fact, no fill');
});

test('the authorize page tells the user about form filling only when that scope is requested', async () => {
  const { renderExtensionAuthorizePage } = await import('../apps/api/src/pages/extension-authorize.ts');
  const base = { extensionId: 'a'.repeat(32), redirectUri: 'https://x.chromiumapp.org/', state: 's', codeChallenge: 'c', nonce: 'n' };
  const withoutFill = renderExtensionAuthorizePage({ ...base, scopes: ['instant_apply:intake:create'] }).html;
  const withFill = renderExtensionAuthorizePage({ ...base, scopes: ['instant_apply:intake:create', 'instant_apply:fill:read'] }).html;
  assert.match(withoutFill, /cannot access your CV, profile facts/);
  assert.doesNotMatch(withoutFill, /only after you click Fill/);
  assert.match(withFill, /only after you click Fill/);
  assert.match(withFill, /never submits applications/);
});

test('only HTTPS frames from another site are offered as embedded forms', () => {
  const page = 'https://careers.acme.test';
  assert.equal(jobpilotIsEmbeddedForm('https://boards.greenhouse.io/embed/job_app?for=acme', page), true);
  assert.equal(jobpilotIsEmbeddedForm('https://careers.acme.test/apply-frame', page), false, 'same-site frames are not hidden from the page');
  assert.equal(jobpilotIsEmbeddedForm('http://jobs.lever.co/acme/apply', page), false);
  assert.equal(jobpilotIsEmbeddedForm('https://user:pass@ats.test/form', page), false);
  assert.equal(jobpilotIsEmbeddedForm('about:blank', page), false);
  assert.equal(jobpilotIsEmbeddedForm('', page), false);
});

test('Workday hosts are recognised by their two documented domains only', () => {
  for (const host of ['acme.wd5.myworkdayjobs.com', 'wd1.myworkdaysite.com', 'ACME.WD12.MYWORKDAYJOBS.COM']) assert.equal(jobpilotIsWorkdayHost(host), true, host);
  for (const host of ['myworkdayjobs.com.evil.io', 'workday.com', 'fakemyworkdayjobs.com', 'jobs.lever.co', '']) assert.equal(jobpilotIsWorkdayHost(host), false, host);
});

test('Workday field ids match fact keys once split into words', () => {
  const facts = [{ key: 'first name', value: 'Ada' }, { key: 'last name', value: 'Obi' }, { key: 'email', value: 'a@x.test' }, { key: 'city', value: 'Lagos' }, { key: 'phone', value: '+234' }];
  const key = (label: string) => jobpilotMatch(label, facts)?.key ?? null;
  assert.equal(key('First Name legalNameSection_firstName'), 'first name');
  assert.equal(key('Last Name legalNameSection_lastName'), 'last name');
  assert.equal(key('City addressSection_city'), 'city');
  assert.equal(key('Phone Number phone-number'), 'phone');
  assert.equal(key('Email Address email'), 'email');
});

test('autocomplete given-name/family-name mean the applicant, while free-text qualifiers still mean someone else', () => {
  const facts = [{ key: 'first name', value: 'Ada' }, { key: 'last name', value: 'Obi' }, { key: 'name', value: 'Ada Obi' }];
  const key = (label: string) => jobpilotMatch(label, facts)?.key ?? null;
  // Seen on every live Greenhouse form: these were left empty before this fix.
  assert.equal(key('First Name* First Name given-name first_name'), 'first name');
  assert.equal(key('Last Name* Last Name family-name last_name'), 'last name');
  assert.equal(key('Name of a family member'), null, 'free-text "family" still means someone else');
  assert.equal(key('Reference given name'), null);
  const withFull = [...facts, { key: 'full name', value: 'Ada Obi' }];
  assert.equal(jobpilotMatch('Legal Name Type here... _systemfield_name', withFull)?.key, 'full name', 'Ashby: "Legal Name" is your full name');
  assert.equal(jobpilotMatch('Legal first name', withFull)?.key, 'first name');
});

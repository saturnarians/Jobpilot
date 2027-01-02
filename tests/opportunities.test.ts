import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dateOrderFor, datesIn, findAiPolicy, findDates, findDeadline, findFee, findRequirements, guessKind, guessLevel, readProgramPage } from '../packages/opportunities/src/page-reader.ts';
import { officialUrl, OpportunityError } from '../packages/opportunities/src/opportunity-service.ts';

test('written dates are read', () => {
  assert.deepEqual(datesIn('Apply by 15th March 2027, or March 20, 2027, or 2027-04-01, or 2027/04/02.'), ['2027-03-15', '2027-03-20', '2027-04-01', '2027-04-02']);
  assert.deepEqual(datesIn('31 February 2027'), [], 'not a real day');
});

test('numbers-only dates: one reading is read as is; two readings follow the site and are flagged', () => {
  assert.deepEqual(findDates('Closes 25/03/2027.'), [{ iso: '2027-03-25', index: 7, written: '25/03/2027', other: null }], '25 cannot be a month');
  assert.deepEqual(datesIn('Closes 12/31/2027', 'DMY'), ['2027-12-31'], '31 cannot be a month, even on a day-first site');
  assert.deepEqual(datesIn('Closes 15.03.2027 or 15-03-2027'), ['2027-03-15', '2027-03-15']);
  const [dayFirst] = findDates('Closes 03/04/2027', 'DMY');
  assert.deepEqual([dayFirst!.iso, dayFirst!.other], ['2027-04-03', '2027-03-04'], '3 April, or March 4');
  const [monthFirst] = findDates('Closes 03/04/2027', 'MDY');
  assert.deepEqual([monthFirst!.iso, monthFirst!.other], ['2027-03-04', '2027-04-03']);
  assert.equal(findDates('Closes 04/04/2027')[0]!.other, null, 'the same day either way');
  assert.deepEqual(datesIn('Ref 10/20/30/2027 or 3/4/27'), [], 'not a date, or a two-digit year');
  assert.deepEqual(datesIn('Closes 31/02/2027'), [], 'not a real day either way');
});

test('the site address decides day or month first', () => {
  assert.equal(dateOrderFor('www.nsf.gov'), 'MDY');
  assert.equal(dateOrderFor('admissions.stanford.edu'), 'MDY');
  assert.equal(dateOrderFor('www.chevening.org'), 'DMY');
  assert.equal(dateOrderFor('www.ukri.org.uk'), 'DMY');
  assert.equal(dateOrderFor('tetfund.gov.ng'), 'DMY', 'a Nigerian government site');
  const page = (url: string) => readProgramPage({ url, today: '2027-01-01', html: '<h1>Study Grant</h1><p>The application deadline is 03/04/2027.</p>' });
  assert.deepEqual([page('https://funder.gov.ng/g').deadline, page('https://funder.gov.ng/g').deadlineCheck],
    ['2027-04-03', { written: '03/04/2027', read: '2027-04-03', other: '2027-03-04' }]);
  assert.equal(page('https://www.nsf.gov/g').deadline, '2027-03-04');
  assert.equal(readProgramPage({ url: 'https://a.example.org/', today: '2027-01-01', html: '<p>Deadline: 25/03/2027.</p>' }).deadlineCheck, null, 'one reading: nothing to check');
});

test('the deadline is the earliest future date in a sentence about a deadline', () => {
  const text = 'Study starts 1 September 2027.\nApplications close on 15 January 2027 at noon.\nResults in May 2027.';
  assert.equal(findDeadline(text, '2027-01-01')?.iso, '2027-01-15');
  assert.equal(findDeadline(text, '2027-01-20'), null, 'a passed deadline is not the deadline');
  assert.equal(findDeadline('The programme begins 1 October 2027.', '2027-01-01'), null, 'no deadline sentence, no guess');
});

test('AI rules count only when the page states them', () => {
  assert.equal(findAiPolicy('Essays written using generative AI are not permitted and will lead to disqualification.'), 'BANNED');
  assert.equal(findAiPolicy('If you use AI tools such as ChatGPT, you must disclose it in your application.'), 'DISCLOSE');
  assert.equal(findAiPolicy('Applicants may use AI tools to check grammar.'), 'ALLOWED');
  assert.equal(findAiPolicy('Write a personal statement of 500 words.'), 'NOT_STATED');
});

test('fee, requirements, type and level', () => {
  assert.equal(findFee('There is no application fee.'), 'NONE');
  assert.equal(findFee('A non-refundable application fee of $50 applies.'), 'FEE');
  assert.equal(findFee('Apply online.'), 'UNKNOWN');
  assert.deepEqual(findRequirements('Send your CV, two references, transcripts and an IELTS score.'),
    ['Reference letters', 'Academic transcripts', 'CV or résumé', 'English test (IELTS/TOEFL)']);
  assert.equal(guessKind('Apply for the fellowship.', 'Global Leaders Fellowship'), 'FELLOWSHIP');
  assert.equal(guessKind('', 'Research Grant'), 'GRANT');
  assert.equal(guessLevel('For PhD candidates.'), 'PHD');
  assert.equal(guessLevel('For Master’s and PhD study.'), 'ANY', 'several levels: not guessed');
});

test('a program page becomes a draft, with what is missing spelled out', () => {
  const draft = readProgramPage({ url: 'https://funder.example.org/s', today: '2027-01-01', html: `<html><head><title>Ignored</title>
    <meta property="og:title" content="Example &amp; Co Scholarship"><meta property="og:site_name" content="Example Trust"></head>
    <body><p>Fully funded Master's scholarships.</p><p>The deadline is 28 February 2027.</p><p>Send a personal statement.</p></body></html>` });
  assert.equal(draft.title, 'Example & Co Scholarship');
  assert.equal(draft.provider, 'Example Trust');
  assert.equal(draft.deadline, '2027-02-28');
  assert.equal(draft.amount, 'Fully funded');
  assert.equal(draft.level, 'MASTERS');
  assert.deepEqual(draft.requirements, ['Personal statement or essay']);
  assert.equal(draft.aiPolicy, 'NOT_STATED');
  assert.ok(draft.missing.some((item) => /AI/.test(item)), 'asks the user to check the AI rules');
  assert.ok(draft.missing.some((item) => /fee/.test(item)));
  const rolling = readProgramPage({ url: 'https://funder.example.org/r', today: '2027-01-01', html: '<h1>Travel Grant</h1><p>Applications are accepted on a rolling basis.</p>' });
  assert.equal(rolling.rolling, true);
  assert.equal(rolling.deadline, null);
  assert.equal(rolling.kind, 'GRANT');
});

test('only https links to a program’s own page are accepted', () => {
  assert.equal(officialUrl('https://www.chevening.org/scholarships/#apply'), 'https://www.chevening.org/scholarships/');
  for (const bad of ['http://funder.org/', 'https://user:pass@funder.org/', 'https://funder.org:8443/', 'https://www.linkedin.com/jobs/1', 'not a url', 42]) {
    assert.throws(() => officialUrl(bad), OpportunityError, String(bad));
  }
});

test('nothing in opportunities can draft, fill or submit an application', () => {
  // Many programs refuse AI-written applications (docs/features/opportunities.md#your-words).
  const files = [...readdirSync('packages/opportunities/src').map((name) => `packages/opportunities/src/${name}`), 'apps/api/src/routes/opportunities.ts',
    'apps/api/src/pages/opportunities.ts', 'apps/api/src/pages/opportunities.client.ts'];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const forbidden of ['generation/', 'browser-prefill/', 'tailoring/', 'application-answers/', 'instant-apply/', 'remote-apply/', 'autopilot']) {
      assert.ok(!source.includes(`/${forbidden}`) && !source.includes(`packages/${forbidden}`), `${file} must not import ${forbidden}`);
    }
  }
  const routes = readFileSync('apps/api/src/routes/opportunities.ts', 'utf8');
  assert.doesNotMatch(routes, /\/(draft|fill|submit|write|generate|essay)\b/, 'no route writes anything for an application');
});

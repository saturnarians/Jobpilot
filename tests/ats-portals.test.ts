import test from 'node:test';
import assert from 'node:assert/strict';
import { ATS_PORTALS, NAMED_PORTALS, portalForHost } from '../packages/browser-prefill/src/ats-portals.ts';
import { classifySubmission, enabledPrefillAdapters, PREFILL_ADAPTERS, resolveAtsTarget, resolvePrefillTarget } from '../packages/browser-prefill/src/prefill-rehearsal.ts';
import { applicationAdapters } from '../packages/automation/src/adapter-registry.ts';
import { autopilotFlagsFromEnv } from '../packages/browser-prefill/src/autopilot.ts';

const CASES: Array<[portal: string, posting: string, form: string]> = [
  ['greenhouse-rehearsal', 'https://job-boards.greenhouse.io/acme/jobs/4012345?gh_src=x', 'https://job-boards.greenhouse.io/acme/jobs/4012345'],
  // The documented embed a company careers page puts in an iframe.
  ['greenhouse-rehearsal', 'https://boards.greenhouse.io/embed/job_app?for=acme&token=4012345&b=https%3A%2F%2Facme.com', 'https://boards.greenhouse.io/acme/jobs/4012345'],
  ['lever-rehearsal', 'https://jobs.lever.co/acme/0F1E2D3C-4B5A-6978-8A9B-0C1D2E3F4A5B', 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/apply'],
  ['lever-rehearsal', 'https://jobs.eu.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/apply', 'https://jobs.eu.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/apply'],
  ['ashby-rehearsal', 'https://jobs.ashbyhq.com/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b', 'https://jobs.ashbyhq.com/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/application'],
  ['workable-rehearsal', 'https://apply.workable.com/huggingface/j/97904bac90/', 'https://apply.workable.com/huggingface/j/97904BAC90/apply/'],
  ['smartrecruiters-rehearsal', 'https://jobs.smartrecruiters.com/Wise/744000158616034-senior-backend-software-engineer', 'https://jobs.smartrecruiters.com/Wise/744000158616034?oga=true'],
  ['smartrecruiters-rehearsal', 'https://jobs.smartrecruiters.com/oneclick-ui/company/Wise/publication/34225731-E7CF-4584-B0B7-78098FE1A66B?dcr_ci=Wise',
    'https://jobs.smartrecruiters.com/oneclick-ui/company/Wise/publication/34225731-e7cf-4584-b0b7-78098fe1a66b'],
  ['recruitee-rehearsal', 'https://bunq.recruitee.com/o/aml-branch-manager', 'https://bunq.recruitee.com/o/aml-branch-manager/c/new'],
  ['teamtailor-rehearsal', 'https://polestar.teamtailor.com/jobs/7610594-customer-engagement-advisor-denmark', 'https://polestar.teamtailor.com/jobs/7610594-customer-engagement-advisor-denmark/applications/new'],
  ['bamboohr-rehearsal', 'https://agbl.bamboohr.com/careers/249', 'https://agbl.bamboohr.com/careers/249'],
  ['breezy-rehearsal', 'https://bold.breezy.hr/p/2d3309664253-bespoke-assembly', 'https://bold.breezy.hr/p/2d3309664253-bespoke-assembly/apply'],
  ['jazzhr-rehearsal', 'https://intellipro.applytojob.com/apply/SJLdwWL7lL/PostSales-Solutions-Engineer', 'https://intellipro.applytojob.com/apply/SJLdwWL7lL/PostSales-Solutions-Engineer'],
  ['personio-rehearsal', 'https://teamative.jobs.personio.de/job/2623782?language=en', 'https://teamative.jobs.personio.de/job/2623782/apply'],
  ['personio-rehearsal', 'https://circus.jobs.personio.com/job/2731150', 'https://circus.jobs.personio.com/job/2731150/apply'],
  ['personio-rehearsal', 'https://chrono24.jobs.personio.de/job/2707585/apply', 'https://chrono24.jobs.personio.de/job/2707585/apply'],
  ['jobvite-rehearsal', 'https://jobs.jobvite.com/xceleratesolutions/job/oNg2Afwp', 'https://jobs.jobvite.com/xceleratesolutions/job/oNg2Afwp/apply'],
];

test('every portal turns a public posting link into its application form link', () => {
  for (const [adapterId, posting, formUrl] of CASES) assert.deepEqual(resolveAtsTarget(posting), { adapterId, formUrl }, posting);
  // Every portal in the table is covered here, so a new one cannot ship without a URL test.
  assert.deepEqual([...new Set(CASES.map(([id]) => id))].sort(), ATS_PORTALS.map((portal) => portal.id).sort());
});

test('look-alike hosts, nested subdomains, non-postings and unsafe URLs are not portals', () => {
  for (const url of [
    'https://recruitee.com/o/job', 'https://a.b.recruitee.com/o/job', 'https://evil-recruitee.com/o/job', 'https://bunq.recruitee.com.evil.io/o/job',
    'https://-bad.teamtailor.com/jobs/1-x', 'https://acme.teamtailor.com/people', 'https://acme.bamboohr.com/careers', 'https://acme.bamboohr.com/careers/abc',
    'https://jobs.smartrecruiters.com/Wise', 'https://jobs.jobvite.com/acme', 'http://acme.breezy.hr/p/2d3309664253-x', 'https://acme.breezy.hr:8443/p/2d3309664253-x',
    'https://user:pw@acme.applytojob.com/apply/SJLdwWL7lL', 'https://jobs.personio.de/job/1', 'https://acme.jobs.personio.de/job/../../admin',
  ]) assert.equal(resolveAtsTarget(url), null, url);
  assert.equal(portalForHost('ACME.Recruitee.com')?.id, 'recruitee-rehearsal');
  // A known portal host with an unknown path is never handed to the generic adapter.
  assert.equal(resolvePrefillTarget('https://acme.bamboohr.com/careers', true), null);
});

test('login-only portals and job boards are never filled, even by the generic adapter', () => {
  for (const url of ['https://acme.wd5.myworkdayjobs.com/en-US/careers/job/123', 'https://careers-acme.icims.com/jobs/123/job', 'https://acme.taleo.net/careersection/jobdetail.ftl',
    'https://career5.successfactors.eu/career?company=acme', 'https://www.linkedin.com/jobs/view/123', 'https://ng.indeed.com/viewjob?jk=1']) {
    assert.equal(resolvePrefillTarget(url, true), null, url);
  }
  assert.equal(resolvePrefillTarget('https://careers.acme.ng/jobs/backend-engineer', true)?.adapterId, 'generic-rehearsal');
});

test('adapters are listed in the registry, fail closed, and appear in messages', () => {
  assert.deepEqual(PREFILL_ADAPTERS.at(-1), 'generic-rehearsal');
  for (const id of PREFILL_ADAPTERS) {
    const entry = applicationAdapters.find((adapter) => adapter.id === id);
    assert.ok(entry, `${id} is in the registry`);
    assert.equal(entry.state, 'DISABLED', `${id} is off until the operator lists it`);
    assert.equal(entry.supportsSubmit, false);
  }
  assert.deepEqual([...enabledPrefillAdapters({ JOBPILOT_PREFILL_ADAPTERS: 'teamtailor-rehearsal, jobvite-rehearsal,nope' })].sort(), ['jobvite-rehearsal', 'teamtailor-rehearsal']);
  assert.match(NAMED_PORTALS, /^Greenhouse, Lever, .* and Jobvite$/);
});

test('a confirmation must appear because of the submit, not be on the page already', () => {
  const form = 'https://careers.acme.ng/apply';
  const thanks = 'Thank you for your interest in Acme! Apply below.';
  assert.equal(classifySubmission({ finalUrl: form, pageText: thanks, pageTextBefore: thanks }, form), 'UNKNOWN', 'wording that was already there');
  assert.equal(classifySubmission({ finalUrl: form, pageText: 'Your application has been submitted.', pageTextBefore: 'Apply for Backend Engineer' }, form), 'CONFIRMED');
  assert.equal(classifySubmission({ finalUrl: `${form}/success`, pageText: thanks, pageTextBefore: thanks }, form), 'CONFIRMED', 'moved to a confirmation path');
  assert.equal(classifySubmission({ finalUrl: form, pageText: 'Please fix the errors below', pageTextBefore: 'Apply' }, form), 'UNKNOWN');
  // Evidence without the before-text (older callers) keeps the previous behaviour.
  assert.equal(classifySubmission({ finalUrl: form, pageText: 'Thanks for applying' }, form), 'CONFIRMED');
});

test('the operator submit list accepts every portal, read from the environment as in production', () => {
  const flags = autopilotFlagsFromEnv({ JOBPILOT_AUTOPILOT_SUBMIT: 'true', JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS: 'workable-rehearsal, smartrecruiters-rehearsal,generic-rehearsal,nope' });
  assert.equal(flags.submit, true);
  assert.deepEqual([...flags.submitAdapters].sort(), ['generic-rehearsal', 'smartrecruiters-rehearsal', 'workable-rehearsal']);
  assert.equal(flags.submitAiAnswers, false);
  assert.equal(autopilotFlagsFromEnv({ JOBPILOT_AUTOPILOT_SUBMIT_AI_ANSWERS: 'true' }).submitAiAnswers, true);
});

test('a Greenhouse embed needs a board name and a numeric job id', () => {
  for (const url of ['https://boards.greenhouse.io/embed/job_app?for=acme', 'https://boards.greenhouse.io/embed/job_app?for=../x&token=1',
    'https://boards.greenhouse.io/embed/job_app?for=acme&token=12a', 'https://boards.greenhouse.io/embed/job_board?for=acme']) {
    assert.equal(resolveAtsTarget(url), null, url);
  }
});

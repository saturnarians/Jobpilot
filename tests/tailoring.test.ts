import test from 'node:test';
import assert from 'node:assert/strict';
import { cvFileName, renderCv, tailorResume, terms, writeCoverLetter } from '../packages/tailoring/src/tailor.ts';
import { tailoredCvFile, tailoredMaterials, tailoringEnabled } from '../packages/composition/src/tailored-materials.ts';
import { parseResume, type Resume } from '../packages/resume/src/resume.ts';
import { readFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';

const resume: Resume = parseResume({
  basics: { name: 'Ada Okafor', label: 'Full-Stack Engineer', email: 'ada@example.com',
    summary: 'Full-stack engineer with four years building payment APIs in TypeScript and Node.js. I enjoy reliable systems.',
    location: { city: 'Lagos', countryCode: 'NG' } },
  work: [
    { name: 'Paystack', position: 'Software Engineer', startDate: '2022-01', highlights: [
      'Designed a React dashboard for merchants', 'Built a Fastify service that settles 2M transactions a day',
      'Cut p95 latency by 40% with Redis caching', 'Mentored two interns', 'Organised the reading club', 'Ran the office quiz'] },
    { name: 'Flutterwave', position: 'Backend Intern', startDate: '2020-06', endDate: '2021-12', highlights: ['Organised team lunches', 'Wrote BullMQ workers for payout retries'] },
  ],
  skills: [{ name: 'Frontend', keywords: ['React', 'CSS'] }, { name: 'Backend', keywords: ['Fastify', 'Node.js', 'Postgres', 'Redis', 'BullMQ'] }],
  projects: [{ name: 'Portfolio site', keywords: ['Astro'] }, { name: 'JobPilot', keywords: ['TypeScript', 'Node.js'], highlights: ['Job application assistant'] }],
  education: [{ institution: 'University of Lagos', studyType: 'B.Sc.', area: 'Computer Science', endDate: '2020' }],
});
const job = { title: 'Backend Engineer (Node.js)', company: 'Moniepoint', description: 'Node.js, Redis and Postgres to build payment services. BullMQ a plus.', requirements: ['3+ years Node.js'] };

test('relevance words: stop words out, tech names whole, light stemming on both sides', () => {
  assert.deepEqual([...terms('We need Node.js, C#, CI/CD and payment services; building APIs.')], ['need', 'node.js', 'c#', 'ci/cd', 'payment', 'service', 'apis']);
});

test('tailoring chooses and orders the user\'s own material; it never adds a claim', () => {
  const tailored = tailorResume(resume, [], job);
  const work = tailored.resume.work!;
  assert.deepEqual(work[0]!.highlights, ['Built a Fastify service that settles 2M transactions a day', 'Cut p95 latency by 40% with Redis caching'],
    'relevant bullets first, unrelated ones trimmed');
  assert.deepEqual(work[1]!.highlights, ['Wrote BullMQ workers for payout retries', 'Organised team lunches'], 'at least two bullets per role');
  assert.deepEqual(work.map((role) => role.name), ['Paystack', 'Flutterwave'], 'roles keep their order');
  assert.deepEqual(tailored.relevantSkills, ['Node.js', 'Postgres', 'Redis', 'BullMQ']);
  assert.deepEqual(tailored.resume.skills?.map((group) => group.name), ['Backend', 'Frontend']);
  assert.deepEqual(tailored.resume.projects?.map((project) => project.name), ['JobPilot'], 'unrelated project dropped');
  assert.deepEqual(parseResume(tailored.resume), tailored.resume);

  // Grounded: every bullet, skill and project in the output exists in the input.
  const source = JSON.stringify(resume);
  for (const role of work) for (const point of role.highlights ?? []) assert.ok(source.includes(point), point);
  for (const group of tailored.resume.skills ?? []) for (const word of group.keywords ?? []) assert.ok(source.includes(word), word);
  assert.ok(resume.work![0]!.highlights!.length === 6, 'the saved resume is not changed');
});

test('the CV and cover letter read well and use only the resume and the job', () => {
  const tailored = tailorResume(resume, [], job);
  const cv = renderCv(tailored);
  assert.match(cv, /^Ada Okafor\nFull-Stack Engineer\nada@example.com · Lagos, Nigeria\n/);
  assert.match(cv, /\nEXPERIENCE\n\nSoftware Engineer — Paystack   Jan 2022 – Present\n• Built a Fastify service/);
  assert.match(cv, /Backend Intern — Flutterwave   Jun 2020 – Dec 2021/);
  assert.match(cv, /Relevant to this role: Node.js, Postgres, Redis, BullMQ/);
  assert.match(cv, /B\.Sc\. Computer Science, University of Lagos/);
  assert.doesNotMatch(cv, /quiz|reading club|Portfolio site/);

  const letter = writeCoverLetter(tailored, job);
  assert.equal(letter, [
    'Dear Hiring Team at Moniepoint,',
    'I am applying for the Backend Engineer (Node.js) role at Moniepoint. I am a full-stack engineer with four years building payment APIs in TypeScript and Node.js.',
    'As Software Engineer at Paystack, I built a Fastify service that settles 2M transactions a day. As Backend Intern at Flutterwave, I wrote BullMQ workers for payout retries.',
    'I work with Node.js, Postgres, Redis and BullMQ, which this role calls for.',
    'I would welcome the chance to discuss how I can contribute to Moniepoint.',
    'Kind regards,\nAda Okafor\nada@example.com',
  ].join('\n\n'));
  const noCompany = writeCoverLetter(tailorResume({ basics: { name: 'Sam' }, work: [{ name: 'X', position: 'Dev', highlights: ['Kept builds green'] }] }, [], { title: 'Dev' }), { title: 'Dev' });
  assert.match(noCompany, /^Dear Hiring Manager,\n\nI am applying for the Dev role\./);
  assert.equal(cvFileName(resume), 'Ada Okafor CV.pdf');
  assert.equal(cvFileName({}), 'CV.pdf');
});

test('profile details fill the header only where the resume has none, and never sensitive answers', () => {
  const facts = [
    { key: 'phone', value: '+234 801 234 5678', verified: true },
    { key: 'email', value: 'other@example.com', verified: true },
    { key: 'linkedin', value: 'https://www.linkedin.com/in/ada', verified: true },
    { key: 'github', value: 'https://github.com/unconfirmed', verified: false },
    { key: 'salary', value: '₦9,000,000', verified: true },
    { key: 'authorized to work', value: 'Yes', verified: true },
  ];
  const tailored = tailorResume(resume, facts, job);
  assert.equal(tailored.resume.basics?.phone, '+234 801 234 5678');
  assert.equal(tailored.resume.basics?.email, 'ada@example.com', 'the resume wins');
  assert.deepEqual(tailored.resume.basics?.profiles?.map((profile) => profile.network), ['LinkedIn'], 'unconfirmed facts are not used');
  const text = renderCv(tailored) + writeCoverLetter(tailored, job);
  assert.doesNotMatch(text, /9,000,000|authori[sz]ed/i);
});

test('source: saved resume, else a cleanly read uploaded CV, else nothing (the original file is attached)', async () => {
  const cleanRead = { read: async () => ({ resume, report: { sections: {}, unplaced: 0, headingsFound: 4, notImported: [] } }) };
  const fromResume = await tailoredMaterials({ resumes: { get: async () => ({ resume }) }, cvReader: { read: async () => { throw new Error('not called'); } } },
    { userId: 'u', tenantId: 't', job, facts: [], cvDocumentId: 'cv' });
  assert.equal(fromResume?.source, 'RESUME');
  assert.equal(fromResume?.cv.fileName, 'Ada Okafor CV.pdf');
  assert.equal(fromResume?.cv.bytes.subarray(0, 5).toString(), '%PDF-');

  const fromCv = await tailoredMaterials({ resumes: { get: async () => null }, cvReader: cleanRead }, { userId: 'u', tenantId: 't', job, facts: [], cvDocumentId: 'cv' });
  assert.equal(fromCv?.source, 'UPLOADED_CV');

  const messy = { read: async () => ({ resume, report: { sections: {}, unplaced: 30, headingsFound: 1, notImported: [] } }) };
  assert.equal(await tailoredMaterials({ resumes: { get: async () => null }, cvReader: messy }, { userId: 'u', tenantId: 't', job, facts: [], cvDocumentId: 'cv' }), null,
    'a CV that did not read cleanly is never rebuilt and sent');
  const scan = { read: async () => { throw new Error('NO_TEXT'); } };
  assert.equal(await tailoredMaterials({ resumes: { get: async () => null }, cvReader: scan }, { userId: 'u', tenantId: 't', job, facts: [], cvDocumentId: 'cv' }), null);
  assert.equal(await tailoredMaterials({ resumes: { get: async () => ({ resume: {} }) }, cvReader: cleanRead }, { userId: 'u', tenantId: 't', job, facts: [], cvDocumentId: null }), null);
  assert.equal(await tailoredMaterials({ resumes: { get: async () => ({ resume }) }, cvReader: cleanRead }, { userId: 'u', tenantId: 't', job: null, facts: [] }), null, 'no job, no tailoring');

  const file = tailoredCvFile(fromResume!.cv);
  assert.equal(basename(file.path), 'Ada Okafor CV.pdf');
  assert.ok(readFileSync(file.path).equals(fromResume!.cv.bytes));
  await file.cleanup();
  assert.equal(existsSync(file.path), false);
  assert.deepEqual([tailoringEnabled({}), tailoringEnabled({ JOBPILOT_TAILORED_APPLICATIONS: 'false' })], [true, false]);

  const again = await tailoredMaterials({ resumes: { get: async () => ({ resume }) }, cvReader: cleanRead }, { userId: 'u', tenantId: 't', job, facts: [] });
  assert.ok(again?.cv.bytes.equals(fromResume!.cv.bytes) && again.coverLetter === fromResume!.coverLetter,
    'deterministic: the approved-submit run sends exactly what the review run filled');
});

test('two points from the same job name the role once (found by the full-journey test)', () => {
  const resume = { basics: { name: 'Ada Testwell' }, work: [{ name: 'Example Labs', position: 'Backend Engineer',
    highlights: ['Built payment APIs in TypeScript and Node.js on PostgreSQL', 'Cut failed payouts by 40%'] }] };
  const job = { title: 'Backend Engineer', company: 'Acme', description: 'Payment APIs in TypeScript, Node.js and PostgreSQL; failed payouts.' };
  const letter = writeCoverLetter(tailorResume(resume, [], job), job);
  assert.match(letter, /As Backend Engineer at Example Labs, I built payment APIs in TypeScript and Node\.js on PostgreSQL\. There, I also cut failed payouts by 40%\./);
  assert.equal(letter.match(/As Backend Engineer at Example Labs/g)?.length, 1);

  const unnamed = { ...resume, work: [{ highlights: resume.work[0]!.highlights }] };
  assert.doesNotMatch(writeCoverLetter(tailorResume(unnamed, [], job), job), /There, I also/, 'no "There" when the role was never named');

  const two = { ...resume, work: [...resume.work, { name: 'Northwind', position: 'Developer', highlights: ['Led the move to Node.js'] }] };
  const both = writeCoverLetter(tailorResume(two, [], job), job);
  assert.match(both, /As Developer at Northwind, I led/, 'points from different jobs still name each role');
});

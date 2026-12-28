import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCv, editLink, levelOf, type CvCheck } from '../packages/ats-cv-check/src/check.ts';
import { jobRelevancy } from '../packages/ats-cv-check/src/relevancy.ts';
import { compareRead } from '../packages/ats-cv-check/src/ats.ts';
import type { Resume } from '../packages/resume/src/resume.ts';

const NOW = new Date('2026-12-28T00:00:00Z');
const STRONG: Resume = {
  basics: { name: 'Ada Testwell', label: 'Backend Engineer', email: 'ada@example.com', phone: '+234 800 000 0000', location: { city: 'Lagos', countryCode: 'NG' },
    profiles: [{ network: 'GitHub', url: 'https://github.com/ada' }],
    summary: 'Backend engineer with 7 years building payment systems in TypeScript and Node.js. Leads small teams and writes clear documentation.' },
  work: [
    { name: 'Example Labs', position: 'Senior Backend Engineer', startDate: '2021-01', highlights: ['Led the rewrite of the payout service, cutting failed payouts by 40%',
      'Mentored 3 engineers; two were promoted within a year', 'Presented the reliability roadmap to 40 engineers and product leads',
      'Collaborated with finance to reconcile 2M transactions a month'] },
    { name: 'Northwind', position: 'Backend Engineer', startDate: '2018-02', endDate: '2020-12', highlights: ['Built a billing API serving 500 requests a second',
      'Debugged a memory leak that crashed workers twice a week', 'Reduced p95 latency from 800 ms to 120 ms'] },
  ],
  education: [{ institution: 'University of Lagos', area: 'Computer Science', studyType: 'BSc', endDate: '2017' }],
  skills: [{ name: 'Backend', keywords: ['TypeScript', 'Node.js', 'PostgreSQL', 'Redis', 'Docker'] }],
};
const WEAK: Resume = {
  basics: { name: 'Bob', email: 'bob@', summary: 'Objective: hard-working team player seeking a role.' },
  work: [{ name: 'Shop', position: 'Developer', highlights: ['Responsible for the website', 'Helped with the database',
    'I worked on many different features for the team and also did a lot of other tasks that were assigned to me by my manager every single week'] }],
  skills: [{ name: 'Coding' }],
};
const check = (resume: Resume) => checkCv(resume, NOW);
const byId = (result: CvCheck, id: string) => result.checks.find((item) => item.id === id)!;

test('scores add up to 100 across five groups, and the same CV always gets the same score', () => {
  const result = check(STRONG);
  assert.deepEqual(Object.values(result.groups).map((group) => group.max), [34, 22, 20, 14, 10]);
  assert.equal(result.checks.reduce((sum, item) => sum + item.max, 0), 100);
  assert.deepEqual(check(STRONG), result, 'rules only: deterministic');
});

test('a strong CV scores high; a weak one low, with a fix for each problem pointing at its field', () => {
  const strong = check(STRONG), weak = check(WEAK);
  assert.ok(strong.score >= 90, `strong ${strong.score}`);
  assert.ok(weak.score <= 45, `weak ${weak.score}`);
  const paths = weak.checks.flatMap((item) => item.issues.map((issue) => issue.path));
  for (const path of ['work.0.highlights.0', 'basics.email', 'basics.phone', 'basics.summary', 'education', 'skills', 'work.0.startDate']) assert.ok(paths.includes(path), path);
  assert.match(byId(weak, 'verbs').issues[0]!.fix, /not "Responsible for"/);
  assert.match(byId(weak, 'filler').issues[0]!.fix, /hard-working/);
  assert.match(byId(weak, 'contact').issues.map((issue) => issue.fix).join(' '), /Objective/);
  assert.ok(weak.checks.every((item) => item.issues.every((issue) => issue.edit.startsWith('/resume'))));
});

test('each Impact, Brevity and Style rule on its own', () => {
  const one = (highlights: string[], extra: Partial<Resume> = {}) => check({ ...STRONG, ...extra, work: [{ ...STRONG.work![0]!, highlights }, STRONG.work![1]!] });
  assert.equal(byId(one(['Built the API']), 'numbers').issues[0]?.path, 'work.0.highlights.0');
  assert.equal(byId(one(['Shipped 3 releases a week']), 'numbers').issues.length, 0);
  assert.equal(byId(one(['Build and run the API for 2 teams']), 'verbs').issues.length, 0, 'present tense counts for a current role');
  assert.equal(byId(one(['Built A for 2 teams', 'Built B for 3 teams', 'Built C for 4 teams']), 'repetition').issues.length, 1);
  assert.equal(byId(one(['I built the API for 2 teams']), 'pronouns').issues.length, 1);
  assert.equal(byId(one(['The API was built for 2 teams']), 'passive').issues.length, 1);
  assert.equal(byId(one(['Mentored 3 engineers; two were promoted']), 'passive').issues.length, 0, 'opens with what the person did');
  const long = Array.from({ length: 35 }, (_, index) => `word${index}`).join(' ');
  assert.match(byId(one([`Built ${long}`]), 'point-length').issues[0]!.fix, /under 30 words/);
  assert.equal(byId(check({ ...STRONG, work: [{ ...STRONG.work![0]!, startDate: '2022-01', endDate: '2021-01' }] }), 'dates').issues[0]?.path, 'work.0.endDate');
  assert.equal(byId(check({ ...STRONG, work: [{ ...STRONG.work![0]!, highlights: Array.from({ length: 10 }, (_, index) => `Built thing ${index}`) }] }), 'points-per-role').issues.length, 1);
});

test('soft skills count when shown in what was done, not when listed', () => {
  assert.equal(byId(check(STRONG), 'soft-skills').points, 10);
  const listed = check({ ...STRONG, skills: [{ name: 'Soft', keywords: ['Communication', 'Teamwork', 'Leadership'] }],
    work: [{ name: 'X', position: 'Engineer', startDate: '2020-01', highlights: ['Built 3 services'] }] });
  assert.ok(byId(listed, 'soft-skills').points < 5, 'listing soft skills is not showing them');
  assert.ok(byId(listed, 'soft-skills').issues.some((issue) => /teamwork/.test(issue.fix)));
});

test('the level follows the CV: entry targets are kinder, and say why', () => {
  assert.equal(levelOf(STRONG, NOW).level, 'SENIOR');
  assert.equal(levelOf({ basics: { label: 'Software Engineering Intern' } }, NOW).level, 'ENTRY');
  assert.equal(levelOf({ education: [{ institution: 'Unilag', startDate: '2023-09', endDate: '2027-07' }] }, NOW).reason, 'You are still studying.');
  assert.equal(levelOf({ work: [{ position: 'Engineer', startDate: '2022-06' }] }, NOW).level, 'MID');
  assert.match(levelOf({ work: [{ position: 'Engineer' }] }, NOW).reason, /No work dates/);

  const student: Resume = { basics: { name: 'Tobi', label: 'Computer Science student', email: 't@example.com', phone: '1', location: { city: 'Lagos' }, url: 'https://t.dev',
    summary: 'Final-year student building web apps with Node.js and React. Won a hackathon and writes a weekly technical blog.' },
    education: [{ institution: 'Unilag', area: 'Computer Science', startDate: '2023-09', endDate: '2027-07' }],
    projects: [{ name: 'Marketplace', highlights: ['Built a campus marketplace used by 1,200 students', 'Wrote tests that reached 80% coverage', 'Collaborated with 2 classmates on the design'] }],
    skills: [{ name: 'Web', keywords: ['JavaScript', 'TypeScript', 'Node.js', 'React', 'Jest'] }] };
  const result = check(student);
  assert.equal(result.level, 'ENTRY');
  assert.equal(byId(result, 'experience').points, 4, 'projects stand in for experience');
  assert.equal(byId(result, 'growth').title, 'Initiative');
  assert.ok(result.score >= 75, `a good student CV scores well: ${result.score}`);
});

test('edit links open the right field in the Resume editor', () => {
  assert.equal(editLink('basics.summary'), '/resume#b-summary');
  assert.equal(editLink('basics.email'), '/resume#b-email');
  assert.equal(editLink('work.2.highlights.1'), '/resume/experience#work-2');
  assert.equal(editLink('work'), '/resume/experience#work-title');
  assert.equal(editLink('education'), '/resume/experience#education-title');
  assert.equal(editLink('projects.0.highlights.0'), '/resume/skills#projects-0');
  assert.equal(editLink('skills'), '/resume/skills#skills');
});

const POSTING = { title: 'Senior Backend Engineer (Node.js)', description: `About us
We build payments for Africa.
What you'll do
Design APIs and own the reliability of our payout platform. We go live weekly.
Requirements:
- 5+ years with TypeScript and Node.js
- PostgreSQL and Redis in production
- Docker and Kubernetes
Nice to have:
- Experience with Kafka
- GraphQL is a plus
Benefits
Health insurance.` };

test('job relevancy: required and preferred from the posting\'s own headings, other spellings count, generic words never do', () => {
  const resume: Resume = { basics: { label: 'Backend Engineer', summary: 'Backend engineer building payment APIs.' },
    work: [{ position: 'Senior Backend Engineer', highlights: ['Built payout services in Node.js on Postgres', 'Ran k8s deployments'] }],
    skills: [{ name: 'Backend', keywords: ['TypeScript', 'Node.js', 'Redis'] }] };
  const result = jobRelevancy(resume, POSTING);
  const need = Object.fromEntries(result.skills.map((item) => [item.skill, [item.need, item.matched]]));
  assert.deepEqual(need, { docker: ['REQUIRED', false], kubernetes: ['REQUIRED', true], 'node.js': ['REQUIRED', true], postgresql: ['REQUIRED', true],
    redis: ['REQUIRED', true], typescript: ['REQUIRED', true], graphql: ['PREFERRED', false], kafka: ['PREFERRED', false], payment: ['MENTIONED', true] },
    'k8s = Kubernetes, Postgres = PostgreSQL, payments = payment; no "javascript" from node.js, no "golang" from "go live"');
  assert.deepEqual(result.missing, { required: ['docker'], preferred: ['graphql', 'kafka'] });
  assert.equal(result.title.closest, 'Backend Engineer');
  assert.ok(result.score >= 70 && result.score <= 85, `score ${result.score}`);
  assert.deepEqual(result.skills.find((item) => item.skill === 'redis')!.where, ['skills'], 'where the CV shows it');

  const withDocker = jobRelevancy({ ...resume, skills: [{ name: 'Backend', keywords: ['TypeScript', 'Node.js', 'Redis', 'Docker'] }] }, POSTING);
  assert.ok(withDocker.score > result.score, 'a required skill weighs more');
  const withKafka = jobRelevancy({ ...resume, skills: [{ name: 'Backend', keywords: ['TypeScript', 'Node.js', 'Redis', 'Kafka'] }] }, POSTING);
  assert.ok(withDocker.score > withKafka.score, 'required counts more than preferred');
});

test('job relevancy without any known skill in the posting: titles only, and said so', () => {
  const result = jobRelevancy({ basics: { label: 'Backend Engineer' } }, { title: 'Backend Engineer', description: 'Join our friendly team in Lagos.' });
  assert.equal(result.keywords, null);
  assert.equal(result.score, 100);
  assert.equal(jobRelevancy({ basics: { label: 'Pastry Chef' } }, { title: 'Backend Engineer', description: '' }).score, 0);
});

test('ATS reading: what the parser got, item by item, and the text it read', () => {
  const lines = (texts: string[]) => texts.map((text) => ({ text, size: 0 }));
  const good = compareRead(STRONG, { lines: lines(['Ada Testwell', 'ada@example.com · +234 800 000 0000', 'EXPERIENCE', 'Senior Backend Engineer — Example Labs Jan 2021',
    'Backend Engineer — Northwind 2018', 'SKILLS', 'TypeScript, Node.js, PostgreSQL, Redis, Docker', 'EDUCATION', 'BSc Computer Science']),
    resume: { basics: { name: 'Ada Testwell' } }, report: { sections: { work: 2, education: 1, skills: 1 }, unplaced: 0, headingsFound: 3, notImported: [] } }, 'GENERATED', null);
  assert.equal(good.score, 100, JSON.stringify(good.items.filter((item) => !item.ok)));
  assert.match(good.text, /^Ada Testwell\n/);

  const scrambled = compareRead(STRONG, { lines: lines(['Testwell Ada Backend', 'Node.js | Redis', 'icon icon icon', 'Lagos', 'x', 'y']),
    resume: { basics: { name: 'Testwell Ada Backend' } }, report: { sections: {}, unplaced: 5, headingsFound: 0, notImported: [] } }, 'UPLOADED', 'cv.pdf');
  const problems = scrambled.items.filter((item) => !item.ok).map((item) => item.label);
  for (const label of ['Name', 'Email', 'Phone', 'Title: Senior Backend Engineer', 'Experience heading', 'Simple layout']) assert.ok(problems.includes(label), label);
  assert.ok(scrambled.score < 40);
  assert.equal(scrambled.fileName, 'cv.pdf');
});

test('"Go" in a skills list is the Go language, and "dynamic" is not a filler word', () => {
  const resume = (keyword: string) => ({ basics: { name: 'Ada' }, skills: [{ name: 'Languages', keywords: [keyword] }] });
  const job = { title: 'Backend Developer', description: 'Requirements:\nGolang' };
  assert.deepEqual(jobRelevancy(resume('Go'), job).missing.required, []);
  assert.deepEqual(jobRelevancy(resume('Go-live planning'), job).missing.required, ['golang'], 'only the word on its own');
  const check = checkCv({ basics: { name: 'Ada' }, work: [{ name: 'X', highlights: ['Built dynamic pricing for 40 hotels'] }] });
  assert.deepEqual(check.checks.find((item) => item.id === 'filler')!.issues, []);
});

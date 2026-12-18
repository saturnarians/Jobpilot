import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCv, normalizeDate, type CvLine } from '../packages/cv-import/src/parse-cv.ts';
import { layoutPage } from '../packages/cv-import/src/extract-core.ts';
import { extractCvLines, CvTextUnreadableError } from '../packages/cv-import/src/extract-lines.ts';
import { compareSections, defaultChoices, mergeResume, readChoices } from '../packages/cv-import/src/merge.ts';
import { CvImportError, CvImportService } from '../packages/cv-import/src/cv-import-service.ts';
import { keepGrounded } from '../packages/cv-import/src/ai-parse.ts';
import { DailyCallBudget, type GenerationRequest } from '../packages/generation/src/text-generation.ts';
import { parseResume, type Resume } from '../packages/resume/src/resume.ts';
import { CvStorageError } from '../packages/storage/src/cv-storage.ts';
import { ResumeConflictError } from '../packages/resume/src/resume-service.ts';
import { toDocx, toPdf } from '../packages/documents/src/document-export.ts';
import { positionedPdf } from './support/positioned-pdf.ts';

const lines = (text: string): CvLine[] => text.split('\n').map((line) => ({ text: line, size: 0 }));

const CV = `ADA OKAFOR
Full-Stack Engineer
Lagos, Nigeria | ada.okafor@example.com | +234 801 234 5678
linkedin.com/in/ada-okafor | github.com/adaokafor | adaokafor.dev

PROFESSIONAL SUMMARY
Full-stack engineer with four years of experience building payment APIs and dashboards in TypeScript and Node.js.

WORK EXPERIENCE
Software Engineer | Paystack                                   Jan 2022 – Present
Lagos, Nigeria
• Built a Fastify service that settles 2M transactions a day
• Cut p95 latency by 40% with Redis caching
Backend Developer Intern, Flutterwave
06/2020 - 12/2021
- Wrote BullMQ workers for payout retries

EDUCATION
University of Lagos
B.Sc. Computer Science, Second Class Upper    2016 - 2020
Relevant coursework: Algorithms, Databases

SKILLS
Languages: TypeScript, JavaScript, SQL
Tools: Docker, Redis, Postgres

PROJECTS
JobPilot | TypeScript, SQLite, Playwright
AI job application assistant that fills forms. https://github.com/saturnarians/jobpilot
• Built a Stagehand form filler

CERTIFICATIONS
AWS Certified Cloud Practitioner - Amazon Web Services, 2023

LANGUAGES
English (Native), Igbo (Fluent), French - Basic

REFERENCES
Available on request`;

test('parser: a typical one-column CV becomes a full, valid resume', () => {
  const { resume, report } = parseCv(lines(CV));
  assert.deepEqual(parseResume(resume), resume, 'always passes the resume validator');
  assert.deepEqual(resume.basics, {
    name: 'Ada Okafor', label: 'Full-Stack Engineer', email: 'ada.okafor@example.com', phone: '+234 801 234 5678', url: 'https://adaokafor.dev/',
    summary: 'Full-stack engineer with four years of experience building payment APIs and dashboards in TypeScript and Node.js.',
    location: { city: 'Lagos', countryCode: 'NG' },
    profiles: [
      { network: 'LinkedIn', username: 'ada-okafor', url: 'https://www.linkedin.com/in/ada-okafor' },
      { network: 'GitHub', username: 'adaokafor', url: 'https://github.com/adaokafor' },
    ],
  });
  assert.deepEqual(resume.work, [
    { name: 'Paystack', position: 'Software Engineer', location: 'Lagos, Nigeria', startDate: '2022-01',
      highlights: ['Built a Fastify service that settles 2M transactions a day', 'Cut p95 latency by 40% with Redis caching'] },
    { name: 'Flutterwave', position: 'Backend Developer Intern', startDate: '2020-06', endDate: '2021-12', highlights: ['Wrote BullMQ workers for payout retries'] },
  ]);
  assert.deepEqual(resume.education, [{ institution: 'University of Lagos', studyType: 'B.Sc.', area: 'Computer Science', startDate: '2016', endDate: '2020',
    score: 'Second Class Upper', courses: ['Algorithms', 'Databases'] }]);
  assert.deepEqual(resume.skills, [{ name: 'Languages', keywords: ['TypeScript', 'JavaScript', 'SQL'] }, { name: 'Tools', keywords: ['Docker', 'Redis', 'Postgres'] }]);
  assert.deepEqual(resume.projects, [{ name: 'JobPilot', url: 'https://github.com/saturnarians/jobpilot', summary: 'AI job application assistant that fills forms.',
    highlights: ['Built a Stagehand form filler'], keywords: ['TypeScript', 'SQLite', 'Playwright'] }]);
  assert.deepEqual(resume.certificates, [{ name: 'AWS Certified Cloud Practitioner', issuer: 'Amazon Web Services', date: '2023' }]);
  assert.deepEqual(resume.languages, [{ language: 'English', fluency: 'Native' }, { language: 'Igbo', fluency: 'Fluent' }, { language: 'French', fluency: 'Basic' }]);
  assert.equal(report.headingsFound, 8);
  assert.equal(report.unplaced, 0);
});

test('parser: dates, heading variants and odd input', () => {
  assert.deepEqual(['Jan 2022', 'September 2019', 'sept. 2018', '03/2021', '2021-3', '2020', 'Spring'].map(normalizeDate),
    ['2022-01', '2019-09', '2018-09', '2021-03', '2021-03', '2020', undefined]);

  const variant = parseCv(lines(`John Smith\njohn@example.co.uk\n\nEmployment History:\nACME LTD — Senior Data Analyst\nMarch 2018 to Current\n* Led a team of 4\nTechnical Skills\nPython | SQL | Tableau\nWork Experience & Internships\nLead Engineer at Initech   2015 – 2018`));
  assert.deepEqual(variant.resume.work?.map((job) => [job.position, job.name, job.startDate, job.endDate]),
    [['Senior Data Analyst', 'ACME LTD', '2018-03', undefined], ['Lead Engineer', 'Initech', '2015', '2018']]);
  assert.deepEqual(variant.resume.skills, [{ name: 'Skills', keywords: ['Python', 'SQL', 'Tableau'] }]);

  const headerOnly = parseCv(lines('Jane Doe\njane@example.com\nSome text with no headings at all, written as a single paragraph about everything.'));
  assert.deepEqual([headerOnly.resume.basics?.name, headerOnly.resume.basics?.email, headerOnly.report.headingsFound], ['Jane Doe', 'jane@example.com', 0]);

  for (const junk of [[], lines(''), lines('%%%%\n12345\n'), lines('x'.repeat(10_000)), lines(Array.from({ length: 5_000 }, (_, i) => `EXPERIENCE\nline ${i} 2020 - 2021`).join('\n'))]) {
    const parsed = parseCv(junk);
    assert.deepEqual(parseResume(parsed.resume), parsed.resume, 'never throws, always valid');
  }
  // Year ranges are not phone numbers; bad links are dropped instead of failing the whole CV.
  const tricky = parseCv(lines('Sam Lee\n2019 - 2021\nhttp://exa mple\nEDUCATION\nCollege of Art, Diploma, 2010'));
  assert.equal(tricky.resume.basics?.phone, undefined);
  assert.equal(tricky.resume.education?.[0]?.institution, 'College of Art');
});

test('parser: jobs written without bullet marks keep every line, and unknown sections are listed, not lost', () => {
  const titleAbove = parseCv(lines(`Jane Doe\njane@x.com\nEXPERIENCE\nSoftware Engineer\nPaystack\nLagos, Nigeria\nJan 2022 - Present\nBuilt payment APIs\nLed code reviews\nBackend Developer\nFlutterwave\nJun 2019 - Dec 2021\nWrote payout workers`));
  assert.deepEqual(titleAbove.resume.work?.map((job) => [job.position, job.name, job.location, job.startDate, job.endDate, job.highlights]), [
    ['Software Engineer', 'Paystack', 'Lagos, Nigeria', '2022-01', undefined, ['Built payment APIs', 'Led code reviews']],
    ['Backend Developer', 'Flutterwave', undefined, '2019-06', '2021-12', ['Wrote payout workers']]]);
  const datesFirst = parseCv(lines(`Jane Doe\njane@x.com\nEXPERIENCE\nJan 2022 - Present\nSoftware Engineer\nPaystack\nBuilt payment APIs\nJun 2019 - Dec 2021\nBackend Developer, Flutterwave\nGrew payouts 30% in 2021 across six markets in Africa`));
  assert.deepEqual(datesFirst.resume.work?.map((job) => [job.position, job.name, job.highlights]), [
    ['Software Engineer', 'Paystack', ['Built payment APIs']], ['Backend Developer', 'Flutterwave', ['Grew payouts 30% in 2021 across six markets in Africa']]]);

  // A heading in the same type as the known ones starts its own section, even with a name JobPilot does not know.
  const sized = parseCv([{ text: 'Jane Doe', size: 20 }, { text: 'jane@x.com', size: 10 }, { text: 'EXPERIENCE', size: 14 },
    { text: 'Software Engineer | Paystack   Jan 2022 - Present', size: 11 }, { text: '• Built APIs', size: 10 },
    { text: 'Mentorship', size: 14 }, { text: 'Taught kids to code at a library', size: 10 }, { text: 'AWARDS', size: 14 }, { text: 'Best intern 2020', size: 10 }]);
  assert.deepEqual(sized.resume.work?.map((job) => job.highlights), [['Built APIs']]);
  assert.deepEqual(sized.report.notImported, ['Mentorship', 'Taught kids to code at a library', 'AWARDS', 'Best intern 2020']);
});

test('layout: two columns are read one after the other, under a full-width header', () => {
  const run = (text: string, x: number, y: number, size = 10) => ({ text, x, y, width: text.length * size * 0.5, size });
  const runs = [
    run('Ada Okafor', 40, 800, 18), run('ada@example.com | +234 801 234 5678 | Lagos, Nigeria', 40, 780),
    // Left sidebar (x 40-200) and main column (x 240+), side by side from y 740 down.
    run('SKILLS', 40, 740), run('TypeScript, Node.js', 40, 725), run('Redis, Postgres', 40, 710), run('LANGUAGES', 40, 680), run('English (Native)', 40, 665),
    run('EXPERIENCE', 240, 740), run('Software Engineer | Paystack', 240, 725), run('Jan 2022 - Present', 470, 725), run('- Built settlement APIs', 240, 710),
    run('EDUCATION', 240, 680), run('University of Lagos', 240, 665), run('B.Sc. Computer Science 2016 - 2020', 240, 650), run('- Graduated top 5%', 240, 600),
  ];
  const text = layoutPage(runs, 595).map((line) => line.text);
  assert.deepEqual(text, [
    'Ada Okafor', 'ada@example.com | +234 801 234 5678 | Lagos, Nigeria',
    'SKILLS', 'TypeScript, Node.js', 'Redis, Postgres', 'LANGUAGES', 'English (Native)',
    'EXPERIENCE', 'Software Engineer | Paystack   Jan 2022 - Present', '- Built settlement APIs', 'EDUCATION', 'University of Lagos',
    'B.Sc. Computer Science 2016 - 2020', '- Graduated top 5%',
  ]);
  const one = layoutPage([run('Ada Okafor', 40, 800), run('EXPERIENCE', 40, 760), run('Engineer, Acme', 40, 745), run('2020 - 2021', 400, 745)], 595);
  assert.deepEqual(one.map((line) => line.text), ['Ada Okafor', 'EXPERIENCE', 'Engineer, Acme   2020 - 2021'], 'one column: a wide gap becomes a separator');
});

test('extraction runs in a worker: PDF (real layout), DOCX, scans and broken files', async () => {
  const twoColumn = positionedPdf([
    { text: 'Ada Okafor', x: 40, y: 800, size: 18 }, { text: 'ada@example.com', x: 40, y: 780 },
    { text: 'SKILLS', x: 40, y: 740 }, { text: 'TypeScript, Node.js', x: 40, y: 725 }, { text: 'Redis', x: 40, y: 710 }, { text: 'Docker', x: 40, y: 695 }, { text: 'Git', x: 40, y: 680 },
    { text: 'EXPERIENCE', x: 260, y: 740 }, { text: 'Software Engineer | Paystack', x: 260, y: 725 }, { text: '2022 - Present', x: 480, y: 725 },
    { text: '- Built settlement APIs', x: 260, y: 710 }, { text: '- Cut latency by 40%', x: 260, y: 695 }, { text: '- Wrote BullMQ workers', x: 260, y: 600 },
  ]);
  const parsed = parseCv(await extractCvLines(twoColumn, 'pdf'));
  assert.deepEqual(parsed.resume.skills, [{ name: 'Skills', keywords: ['TypeScript', 'Node.js', 'Redis', 'Docker', 'Git'] }]);
  assert.deepEqual(parsed.resume.work?.map((job) => [job.position, job.name, job.startDate, job.highlights?.length]), [['Software Engineer', 'Paystack', '2022', 3]]);

  const literal = await extractCvLines(toDocx('Sam Lee\nNotes: <script>alert(1)</script> & 5 > 3\nEXPERIENCE'), 'docx');
  assert.equal(literal[1]?.text, 'Notes: <script>alert(1)</script> & 5 > 3', 'DOCX text is read as text: nothing parsed as markup');
  const docx = parseCv(await extractCvLines(toDocx(CV), 'docx'));
  assert.equal(docx.resume.work?.length, 2);
  assert.equal(docx.resume.basics?.email, 'ada.okafor@example.com');
  assert.equal(parseCv(await extractCvLines(toPdf(CV), 'pdf')).resume.education?.[0]?.institution, 'University of Lagos');

  const scan = positionedPdf([]); // a page with no text layer, like a scanned CV
  await assert.rejects(extractCvLines(scan, 'pdf'), (error: unknown) => error instanceof CvTextUnreadableError && error.reason === 'NO_TEXT');
  await assert.rejects(extractCvLines(Buffer.from('%PDF-1.7 broken'), 'pdf'), CvTextUnreadableError);
  await assert.rejects(extractCvLines(Buffer.from('PK not a zip'), 'docx'), (error: unknown) => error instanceof CvTextUnreadableError && error.reason === 'FAILED');
  await assert.rejects(extractCvLines(toPdf(CV), 'pdf', 1), (error: unknown) => error instanceof CvTextUnreadableError && error.reason === 'TIMEOUT');
});

test('merge: fill never overwrites, add only adds, replace is explicit, keep keeps', () => {
  const current: Resume = {
    basics: { name: 'Ada O.', email: 'ada@work.example', profiles: [{ network: 'GitHub', username: 'old', url: 'https://github.com/old' }] },
    work: [{ name: 'Paystack', position: 'Software Engineer', highlights: ['My own wording'] }],
    skills: [{ name: 'Languages', keywords: ['TypeScript'] }],
  };
  const { resume: proposed } = parseCv(lines(CV));

  const defaults = defaultChoices(current, proposed);
  assert.deepEqual(defaults, { basics: 'fill', work: 'add', education: 'replace', skills: 'add', projects: 'replace', certificates: 'replace', languages: 'replace' });

  const merged = mergeResume(current, proposed, defaults);
  assert.deepEqual(parseResume(merged), merged);
  assert.equal(merged.basics?.name, 'Ada O.', 'fill keeps what the user typed');
  assert.equal(merged.basics?.email, 'ada@work.example');
  assert.equal(merged.basics?.phone, '+234 801 234 5678', 'fill adds what was missing');
  assert.deepEqual(merged.basics?.profiles?.map((profile) => profile.username), ['old', 'ada-okafor'], 'same network kept, new network added');
  assert.deepEqual(merged.work?.map((job) => job.name), ['Paystack', 'Flutterwave'], 'existing job not duplicated');
  assert.deepEqual(merged.work?.[0]?.highlights, ['My own wording'], "the user's edits survive a re-import");
  assert.deepEqual(merged.skills?.find((group) => group.name === 'Languages')?.keywords, ['TypeScript', 'JavaScript', 'SQL'], 'new keywords join the group');
  assert.equal(merged.education?.length, 1);

  const replaced = mergeResume(current, proposed, { ...defaults, basics: 'replace', work: 'replace' });
  assert.equal(replaced.basics?.name, 'Ada Okafor');
  assert.equal(replaced.basics?.email, 'ada.okafor@example.com');
  assert.deepEqual(replaced.basics?.profiles?.map((profile) => profile.username), ['adaokafor', 'ada-okafor']);
  assert.equal(replaced.work?.[0]?.highlights?.length, 2);

  const kept = mergeResume(current, proposed, readChoices({}));
  assert.deepEqual(kept, current, 'missing choices mean keep');
  assert.deepEqual(readChoices({ basics: 'drop-table', work: 'replace', skills: 42 }), { basics: 'keep', work: 'replace', education: 'keep', skills: 'keep', projects: 'keep', certificates: 'keep', languages: 'keep' });
  assert.equal(mergeResume(null, proposed, defaultChoices(null, proposed)).work?.length, 2, 'first import fills everything');
});

test('compare: counts and differences for the review screen', () => {
  const current: Resume = { basics: { name: 'Ada O.', email: 'ada.okafor@example.com' }, work: [{ name: 'Paystack', position: 'Software Engineer' }], skills: [{ name: 'Tools', keywords: ['docker'] }] };
  const sections = compareSections(current, parseCv(lines(CV)).resume);
  const by = Object.fromEntries(sections.map((section) => [section.key, section]));
  assert.deepEqual(by.basics?.differences, [{ field: 'name', current: 'Ada O.', cv: 'Ada Okafor' }], 'same email in other case is not a difference');
  assert.deepEqual([by.work?.found, by.work?.current, by.work?.added], [2, 1, 1]);
  assert.deepEqual(by.work?.preview, ['Software Engineer at Paystack (2022-01 to present), 2 points', 'Backend Developer Intern at Flutterwave (2020-06 to 2021-12), 1 points']);
  assert.equal(by.skills?.added, 5, '3 new languages + Redis and Postgres (Docker already there)');
  assert.deepEqual(by.education?.preview, ['B.Sc. Computer Science, University of Lagos (2016 to 2020)']);
});

test('service: preview saves nothing; apply re-parses on the server and checks the version', async () => {
  const pdf = toPdf(CV);
  const files = {
    async read(userId: string, _tenantId: string, id: string, _format: 'pdf' | 'original') {
      if (userId !== 'ada' || id !== 'cv1') throw new CvStorageError('NOT_FOUND');
      return { bytes: pdf, fileName: 'Ada CV.pdf', mimeType: 'application/pdf' };
    },
  };
  let saved: { resume: Resume; version: number } | null = null;
  const resumes = {
    async get() { return saved ? { ...saved, updatedAt: 'now' } : null; },
    async put(_userId: string, _tenantId: string, input: unknown, expected?: number) {
      if ((saved?.version ?? 0) !== expected) throw new ResumeConflictError(saved?.version ?? 0);
      saved = { resume: parseResume(input), version: (saved?.version ?? 0) + 1 };
      return { ...saved, updatedAt: 'now' };
    },
  };
  const service = new CvImportService(files, resumes);
  const preview = await service.preview('ada', 't', 'cv1');
  assert.equal(saved, null, 'preview saves nothing');
  assert.equal(preview.version, 0);
  assert.equal(preview.source.name, 'Ada CV.pdf');
  await assert.rejects(service.preview('bo', 't', 'cv1'), (error: unknown) => error instanceof CvImportError && error.code === 'NOT_FOUND');

  const stored = await service.apply('ada', 't', 'cv1', preview.choices, preview.version);
  assert.equal(stored.version, 1);
  assert.equal(stored.resume.work?.length, 2);
  await assert.rejects(service.apply('ada', 't', 'cv1', preview.choices, 0), ResumeConflictError, 'a stale preview cannot overwrite');
  const again = await service.apply('ada', 't', 'cv1', readChoices({ work: 'add', skills: 'add' }), 1);
  assert.equal(again.resume.work?.length, 2, 're-importing the same CV adds nothing twice');
});

test('AI read: only text from the CV is kept, the reviewed read is applied, and any failure falls back to the rules', async () => {
  assert.deepEqual(keepGrounded({
    basics: { name: 'Ada Okafor', label: 'Visionary 10x Engineer', location: { city: 'Lagos', countryCode: 'NG' } },
    work: [{ name: 'Paystack', position: 'Software Engineer', startDate: '2022-01', highlights: ['Cut p95 latency by 40% with Redis caching', 'Won a Nobel prize'] },
      { name: 'Invented Corp', startDate: '2010' }],
  }, CV.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')), {
    basics: { name: 'Ada Okafor', location: { city: 'Lagos', countryCode: 'NG' } },
    work: [{ name: 'Paystack', position: 'Software Engineer', startDate: '2022-01', highlights: ['Cut p95 latency by 40% with Redis caching'] }],
  });

  const files = { async read() { return { bytes: toPdf(CV), fileName: 'Ada CV.pdf', mimeType: 'application/pdf' }; } };
  let saved: Resume | null = null;
  const resumes = { async get() { return null; }, async put(_u: string, _t: string, input: unknown) { saved = parseResume(input); return { resume: saved, version: 1, updatedAt: 'now' }; } };
  let calls = 0;
  let reply = JSON.stringify({ basics: { name: 'Ada Okafor', email: 'ada.okafor@example.com' }, work: [{ name: 'Flutterwave', position: 'Backend Developer Intern', highlights: ['Wrote BullMQ workers for payout retries'] }] });
  const ai = { timeoutMs: 1000, budget: new DailyCallBudget(10), generator: { model: 'fake', async generate(request: GenerationRequest) {
    calls++; assert.equal(request.purpose, 'CV_IMPORT'); assert.match(request.userContent, /Paystack/); return { text: reply, model: 'fake', inputTokens: null, outputTokens: null };
  } } };
  const service = new CvImportService(files, resumes, undefined, ai);

  const rules = await service.preview('ada', 't', 'cv1');
  assert.deepEqual([rules.reader, calls], [{ kind: 'RULES', aiAvailable: true }, 0], 'no AI call unless asked');
  const read = await service.preview('ada', 't', 'cv1', true);
  assert.equal(read.reader.kind, 'AI');
  assert.deepEqual(read.proposed.work?.map((job) => job.name), ['Flutterwave']);
  assert.ok(read.report.notImported.some((line) => line.includes('Paystack')), 'CV lines the model left out are listed');

  reply = JSON.stringify({ work: [{ name: 'Something else' }] });
  await service.apply('ada', 't', 'cv1', read.choices, read.version, true);
  assert.deepEqual([saved!.work?.map((job) => job.name), calls], [['Flutterwave'], 1], 'apply saves the reviewed AI read without a second call');

  await assert.rejects(new CvImportService(files, resumes, undefined, ai).apply('ada', 't', 'cv1', read.choices, read.version, true),
    (error: unknown) => error instanceof CvImportError && error.code === 'AI_READ_EXPIRED', 'a lost AI read never saves the unreviewed rules read');

  reply = '{}';
  assert.equal((await service.preview('ada', 't', 'cv1', true)).reader.kind, 'RULES', 'an empty answer falls back to the rules');

  reply = 'not json';
  const failed = await service.preview('ada', 't', 'cv1', true);
  assert.equal(failed.reader.kind, 'RULES');
  assert.match(failed.reader.problem ?? '', /AI read failed/);
  assert.equal(failed.proposed.work?.length, 2, 'the rules read stands in');
  const none = await new CvImportService(files, resumes).preview('ada', 't', 'cv1', true);
  assert.deepEqual([none.reader.kind, none.reader.aiAvailable], ['RULES', false]);
});

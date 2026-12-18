import test from 'node:test';
import assert from 'node:assert/strict';
import { CvTextUnreadableError, readCv } from '../packages/cv-import/src/read-cv.ts';
import { compareSections, defaultChoices, mergeResume, readChoices } from '../packages/cv-import/src/merge.ts';
import { CvImportError, CvImportService } from '../packages/cv-import/src/cv-import-service.ts';
import { keepGrounded } from '../packages/cv-import/src/ai-parse.ts';
import { DailyCallBudget, type GenerationRequest } from '../packages/generation/src/text-generation.ts';
import { parseResume, type Resume } from '../packages/resume/src/resume.ts';
import { CvStorageError } from '../packages/storage/src/cv-storage.ts';
import { ResumeConflictError } from '../packages/resume/src/resume-service.ts';
import { toDocx, toPdf } from '../packages/documents/src/document-export.ts';
import { positionedPdf } from './support/positioned-pdf.ts';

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

test('the Python reader: PDF (real layout), DOCX, scans and broken files', async () => {
  const twoColumn = positionedPdf([
    { text: 'Ada Okafor', x: 40, y: 800, size: 18 }, { text: 'ada@example.com', x: 40, y: 780 },
    { text: 'SKILLS', x: 40, y: 740 }, { text: 'TypeScript, Node.js', x: 40, y: 725 }, { text: 'Redis', x: 40, y: 710 }, { text: 'Docker', x: 40, y: 695 }, { text: 'Git', x: 40, y: 680 },
    { text: 'EXPERIENCE', x: 260, y: 740 }, { text: 'Software Engineer | Paystack', x: 260, y: 725 }, { text: '2022 - Present', x: 480, y: 725 },
    { text: '- Built settlement APIs', x: 260, y: 710 }, { text: '- Cut latency by 40%', x: 260, y: 695 }, { text: '- Wrote BullMQ workers', x: 260, y: 600 },
  ]);
  const parsed = await readCv(twoColumn, 'pdf');
  assert.deepEqual(parsed.resume.skills, [{ name: 'Skills', keywords: ['TypeScript', 'Node.js', 'Redis', 'Docker', 'Git'] }]);
  assert.deepEqual(parsed.resume.work?.map((job) => [job.position, job.name, job.startDate, job.highlights?.length]), [['Software Engineer', 'Paystack', '2022', 3]]);

  const literal = (await readCv(toDocx('Sam Lee\nNotes: <script>alert(1)</script> & 5 > 3\nEXPERIENCE'), 'docx')).lines;
  assert.equal(literal[1]?.text, 'Notes: <script>alert(1)</script> & 5 > 3', 'DOCX text is read as text: nothing parsed as markup');
  const docx = await readCv(toDocx(CV), 'docx');
  assert.equal(docx.resume.work?.length, 2);
  assert.equal(docx.resume.basics?.email, 'ada.okafor@example.com');
  assert.equal((await readCv(toPdf(CV), 'pdf')).resume.education?.[0]?.institution, 'University of Lagos');

  const scan = positionedPdf([]); // a page with no text layer, like a scanned CV
  await assert.rejects(readCv(scan, 'pdf'), (error: unknown) => error instanceof CvTextUnreadableError && error.reason === 'NO_TEXT');
  await assert.rejects(readCv(Buffer.from('%PDF-1.7 broken'), 'pdf'), CvTextUnreadableError);
  await assert.rejects(readCv(Buffer.from('PK not a zip'), 'docx'), (error: unknown) => error instanceof CvTextUnreadableError && error.reason === 'FAILED');
  await assert.rejects(readCv(toPdf(CV), 'pdf', 1), (error: unknown) => error instanceof CvTextUnreadableError && error.reason === 'TIMEOUT');
});

test('merge: fill never overwrites, add only adds, replace is explicit, keep keeps', async () => {
  const current: Resume = {
    basics: { name: 'Ada O.', email: 'ada@work.example', profiles: [{ network: 'GitHub', username: 'old', url: 'https://github.com/old' }] },
    work: [{ name: 'Paystack', position: 'Software Engineer', highlights: ['My own wording'] }],
    skills: [{ name: 'Languages', keywords: ['TypeScript'] }],
  };
  const { resume: proposed } = await readCv(toPdf(CV), 'pdf');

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

test('compare: counts and differences for the review screen', async () => {
  const current: Resume = { basics: { name: 'Ada O.', email: 'ada.okafor@example.com' }, work: [{ name: 'Paystack', position: 'Software Engineer' }], skills: [{ name: 'Tools', keywords: ['docker'] }] };
  const sections = compareSections(current, (await readCv(toPdf(CV), 'pdf')).resume);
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

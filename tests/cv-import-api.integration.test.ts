import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { signUp, startApi } from './support/start-api.ts';
import { toPdf } from '../packages/documents/src/document-export.ts';

const CV = `Ada Okafor
Backend Engineer
ada.okafor@example.com | +234 801 234 5678 | Lagos, Nigeria

EXPERIENCE
Software Engineer | Paystack   Jan 2022 - Present
- Built settlement APIs
Backend Intern, Flutterwave   2020 - 2021
- Wrote payout workers

EDUCATION
University of Lagos
B.Sc. Computer Science   2016 - 2020

SKILLS
TypeScript, Node.js, Postgres`;

test('fill the resume from a CV over HTTP: preview saves nothing, apply fills without overwriting', async (t) => {
  const api = await startApi();
  t.after(() => api.stop());
  const ada = await signUp(api.base, 'cv-import-ada@example.com');
  const bo = await signUp(api.base, 'cv-import-bo@example.com');
  const json = (cookie: string, method: string, path: string, body?: unknown) => fetch(`${api.base}${path}`, {
    method, headers: { cookie, origin: api.base, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  // The user already typed a resume: their name and one job must survive the import.
  assert.equal((await json(ada, 'PUT', '/api/v1/resume', { resume: { basics: { name: 'Ada O.' }, work: [{ name: 'Paystack', position: 'Software Engineer', highlights: ['Mine'] }] }, expectedVersion: 0 })).status, 200);

  const upload = await fetch(`${api.base}/api/v1/profile/cv`, { method: 'POST', headers: { cookie: ada, origin: api.base, 'content-type': 'application/pdf', 'x-file-name': 'Ada CV.pdf' }, body: new Uint8Array(toPdf(CV)) });
  assert.equal(upload.status, 201);
  const cvId = (await upload.json() as { data: { id: string } }).data.id;

  const preview = await json(ada, 'POST', '/api/v1/resume/import/preview', { cvId });
  assert.equal(preview.status, 200);
  const data = (await preview.json() as { data: { version: number; choices: Record<string, string>; sections: Array<{ key: string; found: number; added: number }>; proposed: { work: unknown[] } } }).data;
  assert.equal(data.version, 1);
  assert.equal(data.proposed.work.length, 2);
  assert.deepEqual(data.sections.find((section) => section.key === 'work'), { ...data.sections.find((section) => section.key === 'work'), found: 2, added: 1 });
  assert.equal((await (await json(ada, 'GET', '/api/v1/resume')).json() as { data: { version: number } }).data.version, 1, 'preview saved nothing');

  assert.equal((await json(bo, 'POST', '/api/v1/resume/import/preview', { cvId })).status, 404, "Bo cannot read Ada's CV");
  assert.equal((await json(ada, 'POST', '/api/v1/resume/import/preview', {})).status, 400);

  const applied = await json(ada, 'POST', '/api/v1/resume/import/apply', { cvId, version: data.version, choices: data.choices });
  assert.equal(applied.status, 200);
  const resume = (await applied.json() as { data: { version: number; resume: { basics: Record<string, unknown>; work: Array<{ name: string; highlights?: string[] }>; education: unknown[]; skills: unknown[] } } }).data;
  assert.equal(resume.version, 2);
  assert.equal(resume.resume.basics.name, 'Ada O.', 'what the user typed stays');
  assert.equal(resume.resume.basics.email, 'ada.okafor@example.com', 'missing details are filled');
  assert.deepEqual(resume.resume.work.map((job) => job.name), ['Paystack', 'Flutterwave']);
  assert.deepEqual(resume.resume.work[0]?.highlights, ['Mine']);
  assert.equal(resume.resume.education.length, 1);
  assert.equal(resume.resume.skills.length, 1);

  const stale = await json(ada, 'POST', '/api/v1/resume/import/apply', { cvId, version: data.version, choices: data.choices });
  assert.equal(stale.status, 409, 'an old preview cannot overwrite newer edits');
  assert.equal((await json(ada, 'POST', '/api/v1/resume/import/apply', { cvId, choices: data.choices })).status, 400, 'version is required');

  // The CV files page's script must at least compile (it builds the review screen).
  const page = await (await fetch(`${api.base}/resume/cv`, { headers: { cookie: ada } })).text();
  assert.match(page, /id="cv-import"/);
  // The script holding the review screen: from the <script> opening before it to the next closing tag (string search).
  const lower = page.toLowerCase();
  const at = page.indexOf('/api/v1/resume/import/preview');
  assert.ok(at > 0, 'the review screen script is on the page');
  const open = lower.lastIndexOf('<script', at);
  const code = page.slice(page.indexOf('>', open) + 1, lower.indexOf('</script', at));
  assert.ok(code.includes('/api/v1/resume/import/apply') && code.includes('start(loadCvs);'));
  new Script(code); // throws on a syntax error
});

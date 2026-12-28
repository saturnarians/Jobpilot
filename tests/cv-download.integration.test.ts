import test from 'node:test';
import assert from 'node:assert/strict';
import { signUp, startApi } from './support/start-api.ts';
import { readCv } from '../packages/cv-import/src/read-cv.ts';
import { toPdf } from '../packages/documents/src/document-export.ts';
import { cvFileName } from '../apps/api/src/routes/resume.ts';

const RESUME = {
  basics: { name: 'Adébáyọ̀ Ọlá', label: 'Backend Engineer', email: 'adebayo@example.com', phone: '+234 801 234 5678', location: { city: 'Lagos', countryCode: 'NG' },
    summary: 'Backend engineer building settlement APIs for payments teams across Africa.' },
  work: [{ name: 'Paystack', position: 'Software Engineer', startDate: '2022-01', highlights: ['Built settlement APIs handling ₦2bn in transfers a month'] }],
  skills: [{ name: 'Backend', keywords: ['TypeScript', 'Node.js'] }],
};

test('the PDF keeps a readable form of letters outside Latin-1 and spells out the naira sign', () => {
  const text = toPdf('Adébáyọ̀ Ọlá · Ṣẹ̀gun · Chiọma · ₦500 · José Müller').toString('latin1');
  assert.match(text, /\(Adébáyo Olá · Segun · Chioma · NGN 500 · José Müller\)/);
  assert.match(toPdf('Ɗanjuma Ƙabiru Haɗejia · Łukasz').toString('latin1'), /\(Danjuma Kabiru Hadejia · Lukasz\)/, 'Hausa hooked letters have no accent to drop, but have a plain form');
  assert.match(toPdf('日本').toString('latin1'), /\(\?\?\)/, 'no base letter: still "?"');
});

test('file names are ASCII and fall back to CV', () => {
  assert.equal(cvFileName(RESUME, 'docx'), 'Adebayo-Ola-CV.docx');
  assert.equal(cvFileName({ basics: { name: '  "quotes"/slashes\\ ' } }, 'pdf'), 'quotes-slashes-CV.pdf');
  assert.equal(cvFileName({ basics: { name: 'Ɗanjuma Ƙabiru' } }, 'pdf'), 'Danjuma-Kabiru-CV.pdf');
  assert.equal(cvFileName({ basics: { name: 'Søren Weiß' } }, 'pdf'), 'Soren-Weiss-CV.pdf');
  assert.equal(cvFileName({}, 'pdf'), 'CV.pdf');
});

test('the resume downloads as Word and PDF, and both read back the way an ATS reads them', { timeout: 120_000 }, async (t) => {
  const api = await startApi();
  t.after(() => api.stop());
  const ada = await signUp(api.base, 'cv-download-ada@example.com');
  const get = (cookie: string, path: string) => fetch(`${api.base}${path}`, { headers: { cookie } });

  assert.equal((await get(ada, '/api/v1/resume/export?format=docx')).status, 404, 'nothing to download before a resume');
  assert.equal((await fetch(`${api.base}/api/v1/resume`, { method: 'PUT', headers: { cookie: ada, origin: api.base, 'content-type': 'application/json' },
    body: JSON.stringify({ resume: RESUME, expectedVersion: 0 }) })).status, 200);
  assert.equal((await get(ada, '/api/v1/resume/export?format=rtf')).status, 400);
  assert.equal((await fetch(`${api.base}/api/v1/resume/export?format=pdf`)).status, 401, 'signed in only');

  const docx = await get(ada, '/api/v1/resume/export?format=docx');
  assert.equal(docx.status, 200);
  assert.equal(docx.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(docx.headers.get('content-disposition'), 'attachment; filename="Adebayo-Ola-CV.docx"');
  assert.equal(docx.headers.get('cache-control'), 'private, no-store');
  const word = await readCv(Buffer.from(await docx.arrayBuffer()), 'docx');
  const wordText = word.lines.map((line) => line.text).join('\n');
  assert.match(wordText, /Adébáyọ̀ Ọlá/, 'Word keeps every character');
  assert.match(wordText, /₦2bn/);
  assert.match(wordText, /Paystack/);

  const pdf = await get(ada, '/api/v1/resume/export?format=pdf');
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  const read = (await readCv(Buffer.from(await pdf.arrayBuffer()), 'pdf')).lines.map((line) => line.text).join('\n');
  assert.match(read, /Adébáyo Olá/, 'the name stays readable, not "?"');
  assert.match(read, /NGN 2bn/);
  assert.match(read, /adebayo@example\.com/);

  // The JSON copy is unchanged.
  const json = await get(ada, '/api/v1/resume/export');
  assert.equal(json.headers.get('content-disposition'), 'attachment; filename="resume.json"');
  assert.equal((await json.json() as { basics: { name: string } }).basics.name, 'Adébáyọ̀ Ọlá');
});

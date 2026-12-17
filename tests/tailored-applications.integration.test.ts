import test from 'node:test';
import assert from 'node:assert/strict';
import { signUp, startApi } from './support/start-api.ts';
import { extractCvLines } from '../packages/cv-import/src/extract-lines.ts';

test('every application gets a CV and cover letter tailored to the job, with no button to press', async (t) => {
  const api = await startApi({ JOBPILOT_TEST_INSTANT_APPLY_FIXTURE: '1', JOBPILOT_DISABLE_INSTANT_APPLY_WORKER: '0', JOBPILOT_LLM_PROVIDER: '' });
  t.after(() => api.stop());
  const ada = await signUp(api.base, 'tailored-ada@example.com');
  const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(`${api.base}${path}`, { method, headers: { cookie: ada, origin: api.base, 'content-type': 'application/json', ...extra },
      body: body === undefined ? undefined : JSON.stringify(body) });
    Object.assign(response, { __path: `${method} ${path}` });
    return response;
  };
  const json = async (response: Response) => { const body = await response.json() as { data: any }; assert.ok(response.ok, `${(response as any).__path} ${JSON.stringify(body)}`); return body.data; };

  // Ada's own material: a resume and one confirmed profile fact.
  await json(await call('PUT', '/api/v1/resume', { expectedVersion: 0, resume: {
    basics: { name: 'Ada Okafor', email: 'ada@example.com', summary: 'Platform engineer running TypeScript services in production.' },
    work: [{ name: 'Paystack', position: 'Platform Engineer', startDate: '2022-01', highlights: ['Organised the book club', 'Ran TypeScript services in production for 2M daily transactions', 'Led on-call rotations for payments'] }],
    skills: [{ name: 'Backend', keywords: ['TypeScript', 'Go', 'Kubernetes'] }],
  } }));
  const fact = await json(await call('POST', '/api/v1/profile/facts', { key: 'phone', value: '+234 801 234 5678' }));
  await call('POST', `/api/v1/profile/facts/${fact.id}/confirm`, {});
  const profile = await json(await call('POST', '/api/v1/candidate-profiles', { name: 'Platform', facts: [{ factId: fact.id }], cvDocumentIds: [] }));

  // A job: the fixture extracts "Fixture Platform Engineer" at "Fixture Systems Ltd" (TypeScript services, on-call).
  const intake = await json(await call('POST', '/api/v1/instant-apply/intakes', { sourceUrl: 'https://example.com/jobs/tailored', consent: { processJobPage: true, policyVersion: '1' } }, { 'idempotency-key': 'tailored-1' }));
  const session = intake.sessionId as string;
  for (let i = 0; i < 60 && (await json(await call('GET', `/api/v1/instant-apply/sessions/${session}`))).status !== 'EXTRACTED'; i++) await new Promise((resolve) => setTimeout(resolve, 100));
  await json(await call('POST', `/api/v1/instant-apply/sessions/${session}/profile`, { profileId: profile.id }));

  // What the extension fills: the tailored cover letter, without any draft having been made or approved.
  const fields = (await json(await call('GET', `/api/v1/instant-apply/sessions/${session}/fill-data`))).fields as Array<{ key: string; value: string }>;
  const letter = fields.find((field) => field.key === 'cover letter')?.value ?? '';
  assert.match(letter, /^Dear Hiring Team at Fixture Systems Ltd,/);
  assert.match(letter, /I ran TypeScript services in production for 2M daily transactions\./);
  assert.doesNotMatch(letter, /book club/);

  // What the server fill attaches: the tailored CV, downloadable so Ada can see exactly what went out.
  const cv = await call('GET', `/api/v1/instant-apply/sessions/${session}/application-files/cv.pdf`);
  assert.equal(cv.status, 200);
  assert.equal(cv.headers.get('content-type'), 'application/pdf');
  assert.match(cv.headers.get('content-disposition') ?? '', /filename="Ada Okafor CV\.pdf"/);
  const text = (await extractCvLines(Buffer.from(await cv.arrayBuffer()), 'pdf')).map((line) => line.text).join('\n');
  assert.match(text, /Ada Okafor/);
  assert.match(text, /\+234 801 234 5678/, 'the confirmed phone from the profile fills the header');
  assert.match(text, /Relevant to this role: TypeScript/);
  assert.match(text, /Ran TypeScript services in production/);
  const coverLetter = await call('GET', `/api/v1/instant-apply/sessions/${session}/application-files/cover-letter.txt`);
  assert.equal(await coverLetter.text(), letter, 'the extension and the download carry the same letter');

  // The job's page links both files (links, not buttons).
  const page = await (await call('GET', `/instant-apply/sessions/${session}`)).text();
  assert.match(page, /id="sent-cv"/);
  assert.match(page, /application-files\/cv\.pdf/);
});

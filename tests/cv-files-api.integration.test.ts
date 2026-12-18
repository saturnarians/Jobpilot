import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { signUp, startApi } from './support/start-api.ts';
import { toDocx } from '../packages/documents/src/document-export.ts';

const CONVERTED = Buffer.from('%PDF-1.7\nconverted\n%%EOF');

/** Stands in for Gotenberg: answers the LibreOffice route with a PDF and counts the calls. */
async function fakeGotenberg() {
  let calls = 0;
  const server = createServer(async (request: IncomingMessage, response) => {
    for await (const _chunk of request) { /* drain */ }
    if (request.url === '/health') return response.end('{"status":"up"}');
    if (request.method !== 'POST' || request.url !== '/forms/libreoffice/convert') { response.statusCode = 404; return response.end(); }
    calls++;
    response.setHeader('content-type', 'application/pdf');
    response.end(CONVERTED);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls: () => calls, close: () => server.close() };
}

test('CV files over HTTP: Word in, PDF out for download, owner only', async (t) => {
  const gotenberg = await fakeGotenberg();
  t.after(() => gotenberg.close());
  const api = await startApi({ JOBPILOT_GOTENBERG_URL: gotenberg.url });
  t.after(() => api.stop());
  const ada = await signUp(api.base, 'cv-files-ada@example.com');
  const bo = await signUp(api.base, 'cv-files-bo@example.com');
  const headers = (cookie: string, extra: Record<string, string> = {}) => ({ cookie, origin: api.base, ...extra });

  // A browser that sends a Word file with no type: the name and the bytes settle it.
  const original = toDocx('Ada Lovelace');
  const uploaded = await fetch(`${api.base}/api/v1/profile/cv`, { method: 'POST', headers: headers(ada, { 'x-file-name': encodeURIComponent('Ada Lovelace CV.docx') }), body: new Uint8Array(original) });
  assert.equal(uploaded.status, 201);
  const doc = (await uploaded.json() as { data: { id: string; pdfAvailable: boolean; pdfName: string } }).data;
  assert.deepEqual([doc.pdfAvailable, doc.pdfName, gotenberg.calls()], [true, 'Ada Lovelace CV.pdf', 1]);

  const pdf = await fetch(`${api.base}/api/v1/profile/cv/${doc.id}/download`, { headers: headers(ada) });
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(pdf.headers.get('content-disposition'), `attachment; filename="Ada Lovelace CV.pdf"; filename*=UTF-8''Ada%20Lovelace%20CV.pdf`);
  assert.equal(pdf.headers.get('cache-control'), 'private, no-store');
  assert.equal(pdf.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(Buffer.from(await pdf.arrayBuffer()).equals(CONVERTED));

  const back = await fetch(`${api.base}/api/v1/profile/cv/${doc.id}/download?format=original`, { headers: headers(ada) });
  assert.equal(back.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.ok(Buffer.from(await back.arrayBuffer()).equals(original));

  assert.equal((await fetch(`${api.base}/api/v1/profile/cv/${doc.id}/download`, { headers: headers(bo) })).status, 404, "Bo cannot download Ada's CV");
  assert.equal((await fetch(`${api.base}/api/v1/profile/cv/${doc.id}/download`)).status, 401, 'signed out');

  const listed = (await (await fetch(`${api.base}/api/v1/profile/cv`, { headers: headers(ada) })).json() as { data: Array<Record<string, unknown>> }).data;
  assert.deepEqual(listed.map((row) => [row.originalName, row.pdfAvailable]), [['Ada Lovelace CV.docx', true]]);
  assert.ok(!JSON.stringify(listed).includes('storage'), 'no storage keys in the list');

  const rejected = await fetch(`${api.base}/api/v1/profile/cv`, { method: 'POST', headers: headers(ada, { 'content-type': 'text/plain', 'x-file-name': 'cv.txt' }), body: 'hello' });
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json() as { error: { message: string } }).error.message, /PDF, DOCX or DOC/);

  const page = await (await fetch(`${api.base}/resume/cv`, { headers: headers(ada) })).text();
  assert.match(page, /accept="\.pdf,\.docx,\.doc,/, 'the resume page offers the upload');
});

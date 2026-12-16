import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { CvStorageError, CvStorageService, cvMimeType } from '../packages/storage/src/cv-storage.ts';
import {
  ConversionFailedError, ConverterUnavailableError, converterFromEnv, GotenbergConverter, type DocumentConverter,
} from '../packages/storage/src/document-converter.ts';
import type { VirusScanner } from '../packages/storage/src/virus-scanner.ts';
import { toDocx } from '../packages/documents/src/document-export.ts';
import { AccountDataService } from '../packages/account/src/account-data-service.ts';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOC = 'application/msword';
const CONVERTED = Buffer.from('%PDF-1.7\nconverted from word\n%%EOF');

/** A minimal Word 97 file as far as the signature check goes: OLE2 header plus a "WordDocument" stream name. */
function word97(stream = 'WordDocument'): Buffer {
  const bytes = Buffer.alloc(1024);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(bytes, 0);
  Buffer.from(stream, 'utf16le').copy(bytes, 600);
  return bytes;
}

function fakeConverter(answer: (bytes: Buffer, name: string) => Promise<Buffer> = async () => CONVERTED) {
  const calls: Array<{ size: number; name: string }> = [];
  const converter: DocumentConverter = {
    kind: 'gotenberg',
    async convertToPdf(bytes, name) { calls.push({ size: bytes.length, name }); return answer(bytes, name); },
    async ping() { return true; },
  };
  return { converter, calls };
}

function fakeScanner(infected: (bytes: Buffer) => boolean = () => false) {
  const scanned: Buffer[] = [];
  const scanner: VirusScanner = {
    kind: 'clamd',
    async scan(bytes) { scanned.push(bytes); return infected(bytes) ? { clean: false, signature: 'Eicar' } : { clean: true }; },
    async ping() { return true; },
  };
  return { scanner, scanned };
}

async function setup(options: { production?: boolean; scanner?: VirusScanner | null; converter?: DocumentConverter | null } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-cv-files-'));
  const store = new SqliteStore(join(directory, 'test.sqlite'));
  const auth = new AuthService(store);
  const ada = await auth.register('ada@example.com', 'correct-horse-battery-42');
  const bo = await auth.register('bo@example.com', 'correct-horse-battery-42');
  const root = join(directory, 'private', 'cvs');
  const storage = new CvStorageService(store, root, options.production ?? false, options.scanner ?? null, options.converter ?? null);
  const files = () => readdirSync(storage.root).sort();
  const rows = () => (store.db.prepare('SELECT COUNT(*) AS n FROM cv_documents').get() as { n: number }).n;
  return { directory, store, ada, bo, storage, files, rows, cleanup() { store.close(); rmSync(directory, { recursive: true, force: true }); } };
}

const isCode = (code: string) => (error: unknown) => error instanceof CvStorageError && error.code === code;

test('file type: from the browser, else from the name; bytes must match', async () => {
  assert.equal(cvMimeType('application/pdf; charset=binary', 'cv.bin'), 'application/pdf');
  assert.equal(cvMimeType('', 'My CV.DOCX'), DOCX);
  assert.equal(cvMimeType('application/octet-stream', 'old.doc'), DOC);
  assert.equal(cvMimeType('application/octet-stream', 'notes.txt'), 'application/octet-stream');
  assert.equal(cvMimeType('text/html', 'cv.pdf'), 'text/html', 'a declared wrong type is not overridden by the name');

  const ctx = await setup({ converter: fakeConverter().converter });
  try {
    for (const [name, type, bytes] of [
      ['cv.doc', DOC, word97('Workbook')], // an old Excel file named .doc
      ['cv.doc', DOC, Buffer.from('plain text pretending')],
      ['cv.docx', DOCX, word97()], // a .doc sent as .docx
      ['cv.doc', 'text/html', word97()],
      ['cv.doc', DOC, Buffer.concat([word97(), Buffer.alloc(5 * 1024 * 1024)])], // over 5 MB
    ] as const) {
      await assert.rejects(ctx.storage.upload(ctx.ada.userId, ctx.ada.tenantId, name, type, bytes), isCode('VALIDATION'), `${name} ${type}`);
    }
    assert.deepEqual([ctx.rows(), ctx.files()], [0, []]);
  } finally { ctx.cleanup(); }
});

test('Word upload: scanned, converted, both scanned and stored; PDF used for download and applications', async () => {
  const { converter, calls } = fakeConverter();
  const { scanner, scanned } = fakeScanner();
  const ctx = await setup({ production: true, scanner, converter });
  try {
    const original = toDocx('Ada Lovelace\nAnalytical engines');
    const doc = await ctx.storage.upload(ctx.ada.userId, ctx.ada.tenantId, 'Ada CV (final).docx', '', original);
    assert.deepEqual([doc.mimeType, doc.scanStatus, doc.pdfAvailable, doc.pdfName], [DOCX, 'CLEAN', true, 'Ada CV final.pdf']);
    assert.deepEqual(calls, [{ size: original.length, name: 'Ada CV (final).docx' }]);
    assert.deepEqual(scanned.map((bytes) => bytes.equals(original) ? 'original' : bytes.equals(CONVERTED) ? 'pdf' : '?'), ['original', 'pdf'], 'both files scanned, original first');
    assert.equal(ctx.files().length, 2);

    const listed = await ctx.storage.list(ctx.ada.userId, ctx.ada.tenantId);
    assert.deepEqual(listed.map((row) => [row.originalName, row.pdfAvailable, 'pdfStorageKey' in row]), [['Ada CV (final).docx', true, false]], 'storage keys stay private');

    const pdf = await ctx.storage.read(ctx.ada.userId, ctx.ada.tenantId, String(doc.id), 'pdf');
    assert.deepEqual([pdf.fileName, pdf.mimeType, pdf.bytes.equals(CONVERTED)], ['Ada CV final.pdf', 'application/pdf', true]);
    const back = await ctx.storage.read(ctx.ada.userId, ctx.ada.tenantId, String(doc.id), 'original');
    assert.deepEqual([back.fileName, back.mimeType, back.bytes.equals(original)], ['Ada CV final.docx', DOCX, true]);
    await assert.rejects(ctx.storage.read(ctx.bo.userId, ctx.bo.tenantId, String(doc.id), 'pdf'), isCode('NOT_FOUND'), "Bo cannot read Ada's CV");

    const upload = await ctx.storage.copyForUpload(ctx.ada.userId, ctx.ada.tenantId, String(doc.id));
    assert.ok(upload);
    assert.equal(basename(upload.path), 'Ada CV final.pdf', 'applications attach the PDF');
    assert.ok(readFileSync(upload.path).equals(CONVERTED));
    await upload.cleanup();
    assert.equal(await ctx.storage.copyForUpload(ctx.bo.userId, ctx.bo.tenantId, String(doc.id)), null);

    await ctx.storage.delete(ctx.ada.userId, ctx.ada.tenantId, String(doc.id));
    assert.deepEqual([ctx.rows(), ctx.files()], [0, []], 'deleting removes the original and the PDF');
  } finally { ctx.cleanup(); }
});

test('.doc (Word 97-2003) works the same way', async () => {
  const { converter, calls } = fakeConverter();
  const ctx = await setup({ converter });
  try {
    const doc = await ctx.storage.upload(ctx.ada.userId, ctx.ada.tenantId, 'old.doc', 'application/octet-stream', word97());
    assert.deepEqual([doc.mimeType, doc.pdfAvailable, calls[0]?.name], [DOC, true, 'old.doc']);
    assert.equal((await ctx.storage.read(ctx.ada.userId, ctx.ada.tenantId, String(doc.id), 'pdf')).fileName, 'old.pdf');
  } finally { ctx.cleanup(); }
});

test('PDF upload: never sent to the converter; the upload itself is the PDF', async () => {
  const { converter, calls } = fakeConverter();
  const ctx = await setup({ converter });
  try {
    const bytes = Buffer.from('%PDF-1.7\nmine');
    const doc = await ctx.storage.upload(ctx.ada.userId, ctx.ada.tenantId, 'cv.pdf', 'application/pdf', bytes);
    assert.deepEqual([calls.length, doc.pdfAvailable, ctx.files().length], [0, true, 1]);
    assert.ok((await ctx.storage.read(ctx.ada.userId, ctx.ada.tenantId, String(doc.id), 'pdf')).bytes.equals(bytes));
  } finally { ctx.cleanup(); }
});

test('no converter: production refuses Word (PDFs still work); development keeps Word without a PDF copy', async () => {
  const production = await setup({ production: true, scanner: fakeScanner().scanner, converter: null });
  try {
    await assert.rejects(production.storage.upload(production.ada.userId, production.ada.tenantId, 'cv.docx', DOCX, toDocx('x')), isCode('CONVERTER_UNAVAILABLE'));
    assert.deepEqual([production.rows(), production.files()], [0, []]);
    assert.equal((await production.storage.upload(production.ada.userId, production.ada.tenantId, 'cv.pdf', 'application/pdf', Buffer.from('%PDF-1.7'))).pdfAvailable, true);
  } finally { production.cleanup(); }

  const development = await setup({ converter: null });
  try {
    const doc = await development.storage.upload(development.ada.userId, development.ada.tenantId, 'cv.docx', DOCX, toDocx('x'));
    assert.equal(doc.pdfAvailable, false);
    await assert.rejects(development.storage.read(development.ada.userId, development.ada.tenantId, String(doc.id), 'pdf'), isCode('PDF_UNAVAILABLE'));
    const upload = await development.storage.copyForUpload(development.ada.userId, development.ada.tenantId, String(doc.id));
    assert.equal(basename(upload!.path), 'cv.docx', 'without a PDF copy, applications attach the original');
    await upload!.cleanup();
  } finally { development.cleanup(); }
});

test('conversion problems and an infected PDF store nothing', async () => {
  for (const [answer, code] of [
    [async () => { throw new ConverterUnavailableError('ECONNREFUSED'); }, 'CONVERTER_UNAVAILABLE'],
    [async () => { throw new ConversionFailedError('HTTP 400'); }, 'CONVERSION_FAILED'],
    [async () => { throw new Error('unexpected'); }, 'CONVERSION_FAILED'],
  ] as const) {
    const ctx = await setup({ converter: fakeConverter(answer).converter });
    try {
      await assert.rejects(ctx.storage.upload(ctx.ada.userId, ctx.ada.tenantId, 'cv.docx', DOCX, toDocx('x')), isCode(code));
      assert.deepEqual([ctx.rows(), ctx.files()], [0, []], code);
    } finally { ctx.cleanup(); }
  }
  const { scanner } = fakeScanner((bytes) => bytes.equals(CONVERTED));
  const ctx = await setup({ production: true, scanner, converter: fakeConverter().converter });
  try {
    await assert.rejects(ctx.storage.upload(ctx.ada.userId, ctx.ada.tenantId, 'cv.docx', DOCX, toDocx('x')), isCode('INFECTED'));
    assert.deepEqual([ctx.rows(), ctx.files()], [0, []]);
  } finally { ctx.cleanup(); }
});

test('account deletion removes PDF copies too', async () => {
  const ctx = await setup({ converter: fakeConverter().converter });
  try {
    await ctx.storage.upload(ctx.ada.userId, ctx.ada.tenantId, 'cv.docx', DOCX, toDocx('x'));
    assert.equal(ctx.files().length, 2);
    await new AccountDataService(ctx.store, {
      answers: async () => [], readCv: (key) => ctx.storage.readByStorageKey(key), removeCv: (key) => ctx.storage.removeByStorageKey(key), cancelBilling: async () => undefined,
    }).delete(ctx.ada.userId, ctx.ada.tenantId);
    assert.deepEqual(ctx.files(), []);
  } finally { ctx.cleanup(); }
});

test('Gotenberg client: sends only the file to the LibreOffice route and checks the answer', async () => {
  const seen: Array<{ url: string; field: string | null; name: string | undefined }> = [];
  let reply: () => Response = () => new Response(CONVERTED, { status: 200, headers: { 'content-type': 'application/pdf' } });
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith('/health')) return new Response('{"status":"up"}', { status: 200 });
    const form = init?.body as FormData;
    const file = form.get('files') as File | null;
    seen.push({ url: String(url), field: file ? 'files' : null, name: file?.name });
    assert.deepEqual([...form.keys()], ['files'], 'no downloadFrom, no webhook, nothing else');
    return reply();
  }) as typeof fetch;
  const converter = new GotenbergConverter('http://gotenberg:3000/', fetchImpl);
  assert.ok((await converter.convertToPdf(Buffer.from('x'), 'Résumé final.DOC')).equals(CONVERTED));
  assert.deepEqual(seen[0], { url: 'http://gotenberg:3000/forms/libreoffice/convert', field: 'files', name: 'cv.doc' }, 'the user\'s file name never leaves');
  await converter.convertToPdf(Buffer.from('x'), 'cv.docx');
  assert.equal(seen[1]?.name, 'cv.docx');
  assert.equal(await converter.ping(), true);

  for (const [response, kind] of [
    [() => new Response('busy', { status: 503 }), ConverterUnavailableError],
    [() => new Response('bad file', { status: 400 }), ConversionFailedError],
    [() => new Response('crash', { status: 500 }), ConversionFailedError],
    [() => new Response('<html>not a pdf', { status: 200 }), ConversionFailedError],
    [() => new Response('', { status: 200 }), ConversionFailedError],
    [() => new Response(CONVERTED, { status: 200, headers: { 'content-length': String(16 * 1024 * 1024) } }), ConversionFailedError],
  ] as const) {
    reply = response;
    await assert.rejects(converter.convertToPdf(Buffer.from('x'), 'cv.docx'), kind);
  }
  const down = new GotenbergConverter('http://gotenberg:3000', (async () => { throw new TypeError('fetch failed'); }) as typeof fetch);
  await assert.rejects(down.convertToPdf(Buffer.from('x'), 'cv.docx'), ConverterUnavailableError);
  assert.equal(await down.ping(), false);
});

test('converter setting: off when empty, private http or https only', () => {
  assert.equal(converterFromEnv({}), null);
  assert.equal(converterFromEnv({ JOBPILOT_GOTENBERG_URL: 'http://gotenberg:3000' })?.kind, 'gotenberg');
  assert.ok(converterFromEnv({ JOBPILOT_GOTENBERG_URL: 'http://127.0.0.1:3001' }));
  assert.ok(converterFromEnv({ JOBPILOT_GOTENBERG_URL: 'https://convert.example.com' }));
  assert.throws(() => converterFromEnv({ JOBPILOT_GOTENBERG_URL: 'http://convert.example.com' }), /must use https/);
  assert.throws(() => converterFromEnv({ JOBPILOT_GOTENBERG_URL: 'http://user:pw@gotenberg:3000' }), /just the address/);
  assert.throws(() => converterFromEnv({ JOBPILOT_GOTENBERG_URL: 'gotenberg' }), /must be a URL/);
});

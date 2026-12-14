import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:net';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClamdScanner, parseClamdReply, scannerFromEnv, type ScanResult, type VirusScanner } from '../packages/storage/src/virus-scanner.ts';
import { CvStorageService } from '../packages/storage/src/cv-storage.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SystemStatus } from '../packages/observability/src/status.ts';

/** A fake clamd: decodes INSTREAM chunks exactly as clamd does and answers with `reply(bytes)`. */
async function fakeClamd(reply: (bytes: Buffer) => string | null): Promise<{ port: number; server: Server; received: Buffer[] }> {
  const received: Buffer[] = [];
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let command: string | null = null;
    const body: Buffer[] = [];
    socket.on('data', (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      if (command === null) {
        const end = buffer.indexOf(0);
        if (end < 0) return;
        command = buffer.subarray(0, end).toString();
        buffer = buffer.subarray(end + 1);
        if (command === 'zPING') { socket.end('PONG\0'); return; }
      }
      while (buffer.length >= 4) {
        const size = buffer.readUInt32BE(0);
        if (size === 0) {
          const bytes = Buffer.concat(body);
          received.push(bytes);
          const answer = reply(bytes);
          if (answer !== null) socket.end(`${answer}\0`);
          return;
        }
        if (buffer.length < 4 + size) return;
        body.push(buffer.subarray(4, 4 + size));
        buffer = buffer.subarray(4 + size);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as { port: number }).port, server, received };
}

test('clamd replies: OK is clean, FOUND is infected, anything else gives no verdict', () => {
  assert.deepEqual(parseClamdReply('stream: OK'), { clean: true });
  assert.deepEqual(parseClamdReply('stream: Win.Test.EICAR_HDB-1 FOUND'), { clean: false, signature: 'Win.Test.EICAR_HDB-1' });
  assert.throws(() => parseClamdReply('INSTREAM size limit exceeded. ERROR'), /clamd error/);
  assert.throws(() => parseClamdReply(''), /unexpected reply/);
});

test('INSTREAM sends the whole file in framed chunks; ping, timeout and refused connections behave', async (t) => {
  const clamd = await fakeClamd((bytes) => (bytes.includes('BAD') ? 'stream: Fake.Test FOUND' : 'stream: OK'));
  t.after(() => clamd.server.close());
  const scanner = new ClamdScanner('127.0.0.1', clamd.port, 2_000);
  assert.equal(await scanner.ping(), true);
  const big = Buffer.alloc(200_000, 7); // several 64 KB chunks
  assert.deepEqual(await scanner.scan(big), { clean: true });
  assert.ok(clamd.received[0].equals(big), 'clamd got exactly the uploaded bytes');
  assert.deepEqual(await scanner.scan(Buffer.from('xx BAD xx')), { clean: false, signature: 'Fake.Test' });

  const silent = await fakeClamd(() => null);
  t.after(() => silent.server.close());
  await assert.rejects(new ClamdScanner('127.0.0.1', silent.port, 1_000).scan(Buffer.from('x')), /timed out/);
  await assert.rejects(new ClamdScanner('127.0.0.1', 1, 1_000).scan(Buffer.from('x')), /unavailable/);
  assert.equal(await new ClamdScanner('127.0.0.1', 1, 1_000).ping(), false);
});

test('scanner selection: clamd when configured, the command line in production, none in development', () => {
  assert.equal(scannerFromEnv({ JOBPILOT_CLAMAV_HOST: 'clamav' }, true)?.kind, 'clamd');
  assert.equal(scannerFromEnv({}, true)?.kind, 'clamscan');
  assert.equal(scannerFromEnv({}, false), null);
  assert.throws(() => scannerFromEnv({ JOBPILOT_CLAMAV_HOST: 'clamav', JOBPILOT_CLAMAV_PORT: 'x' }, true), /port/);
});

const PDF = Buffer.from('%PDF-1.4 test');
const stub = (result: ScanResult | Error): VirusScanner => ({ kind: 'clamd', ping: async () => !(result instanceof Error),
  scan: async () => { if (result instanceof Error) throw result; return result; } });

test('uploads: scanned before anything is written; infected or unscanned files are never stored in production', async () => {
  const store = new SqliteStore(':memory:');
  const { userId, tenantId } = await new AuthService(store).register('cv@example.com', 'correct horse battery staple');
  const root = () => mkdtempSync(join(tmpdir(), 'jobpilot-cv-'));

  const infectedDir = root();
  await assert.rejects(new CvStorageService(store, infectedDir, true, stub({ clean: false, signature: 'Eicar' })).upload(userId, tenantId, 'cv.pdf', 'application/pdf', PDF), /INFECTED/);
  assert.deepEqual(readdirSync(infectedDir), [], 'the infected file never touched the disk');

  const downDir = root();
  await assert.rejects(new CvStorageService(store, downDir, true, stub(new Error('down'))).upload(userId, tenantId, 'cv.pdf', 'application/pdf', PDF), /SCANNER_UNAVAILABLE/);
  await assert.rejects(new CvStorageService(store, root(), true, null).upload(userId, tenantId, 'cv.pdf', 'application/pdf', PDF), /SCANNER_UNAVAILABLE/, 'production never stores unscanned');
  assert.deepEqual(readdirSync(downDir), []);

  const cleanDir = root();
  const stored = await new CvStorageService(store, cleanDir, true, stub({ clean: true })).upload(userId, tenantId, 'cv.pdf', 'application/pdf', PDF);
  assert.equal(stored.scanStatus, 'CLEAN');
  assert.equal(readdirSync(cleanDir).length, 1);
  assert.equal((await new CvStorageService(store, root(), false, null).upload(userId, tenantId, 'cv.pdf', 'application/pdf', PDF)).scanStatus, 'UNSCANNED_DEV');
  assert.equal((await new CvStorageService(store, root(), false, stub({ clean: true })).upload(userId, tenantId, 'cv.pdf', 'application/pdf', PDF)).scanStatus, 'CLEAN', 'a configured scanner is used in development too');
});

test('status: scanner DOWN when it stops answering, OFF in development', async () => {
  const store = new SqliteStore(':memory:');
  const level = async (scanner: VirusScanner | null) => (await new SystemStatus(store, () => ({ ai: null, email: true, search: false, scanner })).report())
    .components.find((component) => component.name === 'scanner')?.level;
  assert.equal(await level(stub({ clean: true })), 'OK');
  assert.equal(await level(stub(new Error('down'))), 'DOWN');
  assert.equal(await level(null), 'OFF');
});

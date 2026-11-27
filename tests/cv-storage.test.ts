import test from 'node:test';

import assert from 'node:assert/strict';

import { existsSync, mkdtempSync, rmSync } from 'node:fs';

import { tmpdir } from 'node:os';

import { join } from 'node:path';

import { AuthService } from '../packages/identity/src/auth-service.ts';

import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';

import { CvStorageError, CvStorageService } from '../packages/storage/src/cv-storage.ts';



async function setup() {

  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-cv-'));

  const store = new SqliteStore(join(directory, 'test.sqlite'));

  const account = await new AuthService(store).register('person@example.com', 'correct-horse-battery-42');

  const storage = new CvStorageService(store, join(directory, 'private', 'cvs'), false);

  return { directory, store, account, storage, cleanup() { store.close(); rmSync(directory, { recursive: true, force: true }); } };

}



test('CV storage validates content signatures, stores privately, and isolates metadata by owner', async () => {

  const ctx = await setup();

  try {

    await assert.rejects(() => ctx.storage.upload(ctx.account.userId, ctx.account.tenantId, 'fake.pdf', 'application/pdf', Buffer.from('not a pdf')), (error: unknown) => error instanceof CvStorageError && error.code === 'VALIDATION');

    const doc = await ctx.storage.upload(ctx.account.userId, ctx.account.tenantId, '../resume.pdf', 'application/pdf', Buffer.from('%PDF-1.7\nresume')); 

    assert.equal(doc.scanStatus, 'UNSCANNED_DEV');

    const rows = await ctx.storage.list(ctx.account.userId, ctx.account.tenantId);

    assert.equal(rows.length, 1);

    assert.equal((await ctx.storage.list('other-user', ctx.account.tenantId)).length, 0);

    const storageKey = ctx.store.db.prepare('SELECT storage_key AS key FROM cv_documents WHERE id = ?').get(doc.id) as { key: string };

    assert.ok(existsSync(join(ctx.storage.root, storageKey.key)));

    await assert.rejects(() => ctx.storage.delete('other-user', ctx.account.tenantId, String(doc.id)), (error: unknown) => error instanceof CvStorageError && error.code === 'NOT_FOUND');

    await ctx.storage.delete(ctx.account.userId, ctx.account.tenantId, String(doc.id));

    assert.equal((await ctx.storage.list(ctx.account.userId, ctx.account.tenantId)).length, 0);

  } finally { ctx.cleanup(); }

});



test('production CV storage fails closed for missing or infected scanner and accepts clean scanner result', async () => {

  const { chmodSync, mkdirSync, writeFileSync } = await import('node:fs');

  const ctx = await setup();

  const originalPath = process.env.PATH;

  const scannerBin = join(ctx.directory, 'scanner-bin');

  mkdirSync(scannerBin, { recursive: true });

  try {

    const productionStorage = new CvStorageService(ctx.store, join(ctx.directory, 'private', 'production-cvs'), true);

    process.env.PATH = scannerBin;

    await assert.rejects(() => productionStorage.upload(ctx.account.userId, ctx.account.tenantId, 'resume.pdf', 'application/pdf', Buffer.from('%PDF-1.7\nresume')), (error: unknown) => error instanceof CvStorageError && error.code === 'SCANNER_UNAVAILABLE');

    assert.equal((await productionStorage.list(ctx.account.userId, ctx.account.tenantId)).length, 0);



    const scanner = join(scannerBin, 'clamscan');

    writeFileSync(scanner, '#!/bin/sh\nexit 1\n'); chmodSync(scanner, 0o700);

    await assert.rejects(() => productionStorage.upload(ctx.account.userId, ctx.account.tenantId, 'infected.pdf', 'application/pdf', Buffer.from('%PDF-1.7\ninfected')), (error: unknown) => error instanceof CvStorageError && error.code === 'INFECTED');

    assert.equal((await productionStorage.list(ctx.account.userId, ctx.account.tenantId)).length, 0);



    writeFileSync(scanner, '#!/bin/sh\nexit 0\n'); chmodSync(scanner, 0o700);

    const clean = await productionStorage.upload(ctx.account.userId, ctx.account.tenantId, 'clean.pdf', 'application/pdf', Buffer.from('%PDF-1.7\nclean'));

    assert.equal(clean.scanStatus, 'CLEAN');

    assert.equal((await productionStorage.list(ctx.account.userId, ctx.account.tenantId)).length, 1);

  } finally {

    process.env.PATH = originalPath;

    ctx.cleanup();

  }

});

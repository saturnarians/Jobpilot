import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import type { SqliteStore } from '../../persistence/src/sqlite-store.ts';

const MAX_CV_BYTES = 5 * 1024 * 1024;
const ALLOWED: Record<string, { extension: string; signature: (bytes: Buffer) => boolean }> = {
  'application/pdf': { extension: '.pdf', signature: (bytes) => bytes.subarray(0, 5).toString('ascii') === '%PDF-' },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': {
    extension: '.docx', signature: isDocxBuffer,
  },
};

export class CvStorageError extends Error {
  readonly code: 'VALIDATION' | 'NOT_FOUND' | 'SCANNER_UNAVAILABLE' | 'INFECTED';
  constructor(code: 'VALIDATION' | 'NOT_FOUND' | 'SCANNER_UNAVAILABLE' | 'INFECTED') { super(code); this.code = code; this.name = 'CvStorageError'; }
}

export class CvStorageService {
  readonly root: string;
  private readonly store: SqliteStore;
  private readonly production: boolean;
  constructor(store: SqliteStore, root = process.env.CV_STORAGE_DIR ?? './.private/cvs', production = process.env.NODE_ENV === 'production') {
    this.store = store;
    this.production = production;
    this.root = resolve(root);
    if (this.production && (this.root.split(sep).includes('public') || !isAbsolute(this.root))) throw new Error('CV_STORAGE_DIR must be an absolute private directory in production.');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    try { chmodSync(this.root, 0o700); } catch { /* platform may not support POSIX modes */ }
  }

  upload(userId: string, tenantId: string, originalNameInput: string, mimeType: string, bytes: Buffer): Record<string, unknown> {
    const spec = ALLOWED[mimeType];
    if (!spec || bytes.length === 0 || bytes.length > MAX_CV_BYTES || !spec.signature(bytes)) throw new CvStorageError('VALIDATION');
    const originalName = basename(originalNameInput.replace(/[\\/]/g, '_')).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180) || `resume${spec.extension}`;
    const id = randomUUID();
    const storageKey = `${randomUUID()}${spec.extension}`;
    const path = this.pathFor(storageKey);
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    let scanStatus = 'UNSCANNED_DEV';
    try {
      if (this.production) {
        // Production fails closed: deploy ClamAV and keep the scanner executable available to the API process.
        execFileSync('clamscan', ['--no-summary', '--infected', path], { stdio: 'ignore', timeout: 15_000 });
        scanStatus = 'CLEAN';
      }
      const now = new Date().toISOString();
      this.store.db.prepare(`INSERT INTO cv_documents(id, user_id, tenant_id, original_name, storage_key, mime_type, size_bytes, sha256, scan_status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, userId, tenantId, originalName, storageKey, mimeType, bytes.length, createHash('sha256').update(bytes).digest('hex'), scanStatus, now);
      return { id, originalName, mimeType, sizeBytes: bytes.length, scanStatus, createdAt: now };
    } catch (error) {
      try { unlinkSync(path); } catch { /* best-effort cleanup */ }
      if (this.production && isInfected(error)) throw new CvStorageError('INFECTED');
      if (this.production) throw new CvStorageError('SCANNER_UNAVAILABLE');
      throw error;
    }
  }

  list(userId: string, tenantId: string): Record<string, unknown>[] {
    return this.store.db.prepare(`SELECT id, original_name AS originalName, mime_type AS mimeType, size_bytes AS sizeBytes,
      scan_status AS scanStatus, created_at AS createdAt FROM cv_documents WHERE user_id = ? AND tenant_id = ? ORDER BY created_at DESC`)
      .all(userId, tenantId) as Record<string, unknown>[];
  }

  delete(userId: string, tenantId: string, documentId: string): void {
    const row = this.store.db.prepare('SELECT storage_key AS storageKey FROM cv_documents WHERE id = ? AND user_id = ? AND tenant_id = ?')
      .get(documentId, userId, tenantId) as { storageKey: string } | undefined;
    if (!row) throw new CvStorageError('NOT_FOUND');
    const path = this.pathFor(row.storageKey);
    this.store.db.prepare('DELETE FROM cv_documents WHERE id = ? AND user_id = ? AND tenant_id = ?').run(documentId, userId, tenantId);
    try { unlinkSync(path); } catch { /* metadata deletion must not disclose other users' objects */ }
  }

  private pathFor(key: string): string {
    if (basename(key) !== key || key.includes('..')) throw new CvStorageError('VALIDATION');
    const path = resolve(join(this.root, key));
    if (!path.startsWith(`${this.root}${sep}`)) throw new CvStorageError('VALIDATION');
    return path;
  }
}

function isScannerMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: string }).code === 'ENOENT';
}
function isInfected(error: unknown): boolean {
  // clamscan exits with status 1 when malware is detected; status 2 is an operational failure.
  return typeof error === 'object' && error !== null && 'status' in error && (error as { status?: number }).status === 1;
}

function isDocxBuffer(bytes: Buffer): boolean {
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return false;
  let eocd = -1;
  const lowerBound = Math.max(0, bytes.length - 65_557);
  for (let offset = bytes.length - 22; offset >= lowerBound; offset--) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) return false;
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const directorySize = bytes.readUInt32LE(eocd + 12);
  let offset = bytes.readUInt32LE(eocd + 16);
  if (offset + directorySize > eocd) return false;
  const directoryEnd = offset + directorySize;
  const names = new Set<string>();
  let totalExpandedBytes = 0;
  for (let entry = 0; entry < entryCount; entry++) {
    if (offset + 46 > directoryEnd || bytes.readUInt32LE(offset) !== 0x02014b50) return false;
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const expandedSize = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const next = offset + 46 + nameLength + extraLength + commentLength;
    if (next > directoryEnd || nameLength === 0) return false;
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    if (name.startsWith('/') || name.split('/').includes('..')) return false;
    names.add(name);
    totalExpandedBytes += expandedSize;
    if (totalExpandedBytes > 20 * 1024 * 1024 || compressedSize > MAX_CV_BYTES) return false;
    offset = next;
  }
  return names.has('[Content_Types].xml') && names.has('word/document.xml');
}

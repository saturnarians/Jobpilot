import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { scannerFromEnv, type VirusScanner } from './virus-scanner.ts';

const MAX_CV_BYTES = 5 * 1024 * 1024;
const ALLOWED: Record<string, { extension: string; signature: (bytes: Buffer) => boolean }> = {
  'application/pdf': { extension: '.pdf', signature: (bytes) => bytes.subarray(0, 5).toString('ascii') === '%PDF-' },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { extension: '.docx', signature: isDocxBuffer },
};

export class CvStorageError extends Error {
  readonly code: 'VALIDATION' | 'NOT_FOUND' | 'SCANNER_UNAVAILABLE' | 'INFECTED';
  constructor(code: 'VALIDATION' | 'NOT_FOUND' | 'SCANNER_UNAVAILABLE' | 'INFECTED') {
    super(code); this.code = code; this.name = 'CvStorageError';
  }
}

/** Private filesystem bytes with async, tenant-scoped database metadata. */
export class CvStorageService {
  readonly root: string;
  private readonly database: DatabasePort;
  private readonly production: boolean;

  /** null in development without JOBPILOT_CLAMAV_HOST: uploads are stored as UNSCANNED_DEV. */
  readonly scanner: VirusScanner | null;

  constructor(database: DatabasePort, root = process.env.CV_STORAGE_DIR || './.private/cvs', production = process.env.NODE_ENV === 'production',
    scanner: VirusScanner | null = scannerFromEnv(process.env, production)) {
    this.database = database;
    this.production = production;
    this.scanner = scanner;
    this.root = resolve(root);
    if (this.production && (this.root.split(sep).includes('public') || !isAbsolute(this.root))) {
      throw new Error('CV_STORAGE_DIR must be an absolute private directory in production.');
    }
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    try { chmodSync(this.root, 0o700); } catch { /* platform may not support POSIX modes */ }
  }

  async upload(userId: string, tenantId: string, originalNameInput: string, mimeType: string, bytes: Buffer): Promise<Record<string, unknown>> {
    const spec = ALLOWED[mimeType];
    if (!spec || bytes.length === 0 || bytes.length > MAX_CV_BYTES || !spec.signature(bytes)) throw new CvStorageError('VALIDATION');
    const originalName = basename(originalNameInput.replace(/[\\/]/g, '_')).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180) || `resume${spec.extension}`;
    const id = randomUUID();
    const storageKey = `${randomUUID()}${spec.extension}`;
    const path = this.pathFor(storageKey);
    // Scan before anything touches the CV folder, and without blocking the API (docs/operations/virus-scanning.md).
    // Production fails closed: no scanner verdict, no stored file.
    let scanStatus = 'UNSCANNED_DEV';
    if (this.production || this.scanner) {
      if (!this.scanner) throw new CvStorageError('SCANNER_UNAVAILABLE');
      let verdict;
      try { verdict = await this.scanner.scan(bytes); } catch { throw new CvStorageError('SCANNER_UNAVAILABLE'); }
      if (!verdict.clean) throw new CvStorageError('INFECTED');
      scanStatus = 'CLEAN';
    }
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    try {
      const now = new Date().toISOString();
      await this.database.execute(`INSERT INTO cv_documents(id, user_id, tenant_id, original_name, storage_key, mime_type, size_bytes, sha256, scan_status, created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id,userId,tenantId,originalName,storageKey,mimeType,bytes.length,createHash('sha256').update(bytes).digest('hex'),scanStatus,now]);
      return { id, originalName, mimeType, sizeBytes: bytes.length, scanStatus, createdAt: now };
    } catch (error) {
      try { unlinkSync(path); } catch { /* best-effort cleanup of bytes if metadata insert or scanning fails */ }
      throw error;
    }
  }

  async list(userId: string, tenantId: string): Promise<Record<string, unknown>[]> {
    return this.database.query<Record<string, unknown>>(`SELECT id, original_name AS "originalName", mime_type AS "mimeType",
      size_bytes AS "sizeBytes", scan_status AS "scanStatus", created_at AS "createdAt"
      FROM cv_documents WHERE user_id=$1 AND tenant_id=$2 ORDER BY created_at DESC`, [userId,tenantId]);
  }

  async delete(userId: string, tenantId: string, documentId: string): Promise<void> {
    const row = await this.database.queryOne<{ storageKey: string }>(
      'SELECT storage_key AS "storageKey" FROM cv_documents WHERE id=$1 AND user_id=$2 AND tenant_id=$3',
      [documentId,userId,tenantId]);
    if (!row) throw new CvStorageError('NOT_FOUND');
    const path = this.pathFor(row.storageKey);
    const deleted = await this.database.execute(
      'DELETE FROM cv_documents WHERE id=$1 AND user_id=$2 AND tenant_id=$3', [documentId,userId,tenantId]);
    if (!deleted.changes) throw new CvStorageError('NOT_FOUND');
    try { unlinkSync(path); } catch { /* metadata deletion must not disclose other users' objects */ }
  }

  /**
   * Copies an owned CV into a private temporary folder under its original file name, for a form upload
   * that the user approved. Production only releases files that passed the malware scan.
   * The caller must run the returned cleanup.
   */
  async copyForUpload(userId: string, tenantId: string, documentId: string): Promise<{ path: string; cleanup: () => Promise<void> } | null> {
    const row = await this.database.queryOne<{ storageKey: string; originalName: string; scanStatus: string }>(
      'SELECT storage_key AS "storageKey",original_name AS "originalName",scan_status AS "scanStatus" FROM cv_documents WHERE id=$1 AND user_id=$2 AND tenant_id=$3',
      [documentId,userId,tenantId]);
    if (!row) return null;
    if (row.scanStatus !== 'CLEAN' && (this.production || row.scanStatus !== 'UNSCANNED_DEV')) return null;
    const directory = mkdtempSync(join(tmpdir(), 'jobpilot-upload-'));
    chmodSync(directory, 0o700);
    const extension = extname(row.storageKey);
    const safeName = `${basename(row.originalName, extname(row.originalName)).replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 80) || 'CV'}${extension}`;
    const path = join(directory, safeName);
    copyFileSync(this.pathFor(row.storageKey), path);
    chmodSync(path, 0o600);
    return { path, cleanup: async () => { rmSync(directory, { recursive: true, force: true }); } };
  }

  /** Bytes of a stored CV by storage key (account export). Returns null if the file is missing. */
  readByStorageKey(key: string): Buffer | null {
    try { return readFileSync(this.pathFor(key)); } catch { return null; }
  }

  /** Removes a stored CV file by storage key (account deletion, after its metadata row is gone). */
  removeByStorageKey(key: string): void {
    try { unlinkSync(this.pathFor(key)); } catch { /* already gone */ }
  }

  private pathFor(key: string): string {
    if (basename(key) !== key || key.includes('..')) throw new CvStorageError('VALIDATION');
    const path = resolve(join(this.root, key));
    if (!path.startsWith(`${this.root}${sep}`)) throw new CvStorageError('VALIDATION');
    return path;
  }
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

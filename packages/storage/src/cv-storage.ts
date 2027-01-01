import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
// Request paths use the promise versions, so a slow disk never holds the API's only thread; the two account-export
// helpers at the bottom stay synchronous because their port is synchronous, and they run rarely.
import { chmod, copyFile, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { scannerFromEnv, type VirusScanner } from './virus-scanner.ts';
import { ConverterUnavailableError, converterFromEnv, type DocumentConverter } from './document-converter.ts';

const MAX_CV_BYTES = 5 * 1024 * 1024;
const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOC = 'application/msword';
const ALLOWED: Record<string, { extension: string; signature: (bytes: Buffer) => boolean }> = {
  [PDF]: { extension: '.pdf', signature: (bytes) => bytes.subarray(0, 5).toString('ascii') === '%PDF-' },
  [DOCX]: { extension: '.docx', signature: isDocxBuffer },
  [DOC]: { extension: '.doc', signature: isWord97Buffer },
};
const BY_EXTENSION: Record<string, string> = { '.pdf': PDF, '.docx': DOCX, '.doc': DOC };

/**
 * The file's type from what the browser sent, falling back to the file name: some browsers and systems send .doc and
 * .docx as application/octet-stream or with no type at all. The bytes are checked against the type afterwards.
 */
export function cvMimeType(declared: string, fileName: string): string {
  const type = declared.split(';')[0]!.trim().toLowerCase();
  if (ALLOWED[type]) return type;
  if (!type || type === 'application/octet-stream') return BY_EXTENSION[extname(fileName).toLowerCase()] ?? type;
  return type;
}

export type CvStorageErrorCode = 'VALIDATION' | 'NOT_FOUND' | 'SCANNER_UNAVAILABLE' | 'INFECTED' | 'CONVERTER_UNAVAILABLE' | 'CONVERSION_FAILED' | 'PDF_UNAVAILABLE';
export class CvStorageError extends Error {
  readonly code: CvStorageErrorCode;
  constructor(code: CvStorageErrorCode) {
    super(code); this.code = code; this.name = 'CvStorageError';
  }
}

/** A stored CV file ready to send: the PDF (made from a Word upload, or the upload itself) or the original upload. */
export interface CvFile { bytes: Buffer; fileName: string; mimeType: string }

/** Private filesystem bytes with async, tenant-scoped database metadata. */
export class CvStorageService {
  readonly root: string;
  private readonly database: DatabasePort;
  private readonly production: boolean;

  /** null in development without JOBPILOT_CLAMAV_HOST: uploads are stored as UNSCANNED_DEV. */
  readonly scanner: VirusScanner | null;
  /**
   * Word → PDF (Gotenberg). null without JOBPILOT_GOTENBERG_URL: in production Word uploads are then refused (the PDF is
   * what applications use); in development they are stored without a PDF copy.
   */
  readonly converter: DocumentConverter | null;

  constructor(database: DatabasePort, root = process.env.CV_STORAGE_DIR || './.private/cvs', production = process.env.NODE_ENV === 'production',
    scanner: VirusScanner | null = scannerFromEnv(process.env, production), converter: DocumentConverter | null = converterFromEnv(process.env)) {
    this.database = database;
    this.production = production;
    this.scanner = scanner;
    this.converter = converter;
    this.root = resolve(root);
    if (this.production && (this.root.split(sep).includes('public') || !isAbsolute(this.root))) {
      throw new Error('CV_STORAGE_DIR must be an absolute private directory in production.');
    }
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    try { chmodSync(this.root, 0o700); } catch { /* platform may not support POSIX modes */ }
  }

  async upload(userId: string, tenantId: string, originalNameInput: string, declaredType: string, bytes: Buffer): Promise<Record<string, unknown>> {
    const mimeType = cvMimeType(declaredType, originalNameInput);
    const spec = ALLOWED[mimeType];
    if (!spec || bytes.length === 0 || bytes.length > MAX_CV_BYTES || !spec.signature(bytes)) throw new CvStorageError('VALIDATION');
    const originalName = basename(originalNameInput.replace(/[\\/]/g, '_')).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180) || `resume${spec.extension}`;
    const isWord = mimeType !== PDF;
    // Production applies with the PDF copy, so a Word file is refused when it cannot be converted. Checked before
    // scanning so the user hears why at once.
    if (isWord && !this.converter && this.production) throw new CvStorageError('CONVERTER_UNAVAILABLE');
    const id = randomUUID();
    const storageKey = `${randomUUID()}${spec.extension}`;
    const path = this.pathFor(storageKey);
    // Scan before anything touches the CV folder, and without blocking the API (docs/operations/virus-scanning.md).
    // Production fails closed: no scanner verdict, no stored file.
    let scanStatus = 'UNSCANNED_DEV';
    if (this.production || this.scanner) {
      await this.scan(bytes);
      scanStatus = 'CLEAN';
    }
    // Word → PDF in the isolated converter, after the original passed the scan. The PDF is scanned too: it came out of
    // a program that just parsed an untrusted file.
    let pdf: Buffer | null = null;
    if (isWord && this.converter) {
      try { pdf = await this.converter.convertToPdf(bytes, originalName); }
      catch (error) { throw new CvStorageError(error instanceof ConverterUnavailableError ? 'CONVERTER_UNAVAILABLE' : 'CONVERSION_FAILED'); }
      if (this.production || this.scanner) await this.scan(pdf);
    }
    const pdfKey = pdf ? `${randomUUID()}.pdf` : null;
    const pdfPath = pdfKey ? this.pathFor(pdfKey) : null;
    await writeFile(path, bytes, { flag: 'wx', mode: 0o600 });
    try {
      if (pdf && pdfPath) await writeFile(pdfPath, pdf, { flag: 'wx', mode: 0o600 });
      const now = new Date().toISOString();
      await this.database.execute(`INSERT INTO cv_documents(id, user_id, tenant_id, original_name, storage_key, mime_type, size_bytes, sha256, scan_status, created_at,
          pdf_storage_key, pdf_size_bytes, pdf_sha256)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [id,userId,tenantId,originalName,storageKey,mimeType,bytes.length,sha256(bytes),scanStatus,now,
          pdfKey, pdf ? pdf.length : null, pdf ? sha256(pdf) : null]);
      return { id, originalName, mimeType, sizeBytes: bytes.length, scanStatus, createdAt: now, pdfAvailable: mimeType === PDF || pdf !== null, pdfName: pdfName(originalName) };
    } catch (error) {
      await unlink(path).catch(() => { /* best-effort cleanup of bytes if metadata insert fails */ });
      if (pdfPath) await unlink(pdfPath).catch(() => { /* same */ });
      throw error;
    }
  }

  private async scan(bytes: Buffer): Promise<void> {
    if (!this.scanner) throw new CvStorageError('SCANNER_UNAVAILABLE');
    let verdict;
    try { verdict = await this.scanner.scan(bytes); } catch { throw new CvStorageError('SCANNER_UNAVAILABLE'); }
    if (!verdict.clean) throw new CvStorageError('INFECTED');
  }

  async list(userId: string, tenantId: string): Promise<Record<string, unknown>[]> {
    const rows = await this.database.query<Record<string, unknown> & { originalName: string; mimeType: string; pdfStorageKey: string | null }>(
      `SELECT id, original_name AS "originalName", mime_type AS "mimeType",
      size_bytes AS "sizeBytes", scan_status AS "scanStatus", created_at AS "createdAt", pdf_storage_key AS "pdfStorageKey"
      FROM cv_documents WHERE user_id=$1 AND tenant_id=$2 ORDER BY created_at DESC`, [userId,tenantId]);
    return rows.map(({ pdfStorageKey, ...row }) => ({ ...row, pdfAvailable: row.mimeType === PDF || Boolean(pdfStorageKey), pdfName: pdfName(row.originalName) }));
  }

  async delete(userId: string, tenantId: string, documentId: string): Promise<void> {
    const row = await this.database.queryOne<{ storageKey: string; pdfStorageKey: string | null }>(
      'SELECT storage_key AS "storageKey", pdf_storage_key AS "pdfStorageKey" FROM cv_documents WHERE id=$1 AND user_id=$2 AND tenant_id=$3',
      [documentId,userId,tenantId]);
    if (!row) throw new CvStorageError('NOT_FOUND');
    const paths = [row.storageKey, row.pdfStorageKey].filter((key): key is string => Boolean(key)).map((key) => this.pathFor(key));
    const deleted = await this.database.execute(
      'DELETE FROM cv_documents WHERE id=$1 AND user_id=$2 AND tenant_id=$3', [documentId,userId,tenantId]);
    if (!deleted.changes) throw new CvStorageError('NOT_FOUND');
    for (const path of paths) await unlink(path).catch(() => { /* metadata deletion must not disclose other users' objects */ });
  }

  /**
   * An owned CV to download: 'pdf' gives the PDF (the converted copy of a Word upload, or the PDF upload itself);
   * 'original' gives exactly what was uploaded. Production only releases files that passed the malware scan.
   * Throws NOT_FOUND for someone else's file and PDF_UNAVAILABLE for a Word file stored without a PDF copy.
   */
  async read(userId: string, tenantId: string, documentId: string, format: 'pdf' | 'original'): Promise<CvFile> {
    const row = await this.#owned(userId, tenantId, documentId);
    if (!row) throw new CvStorageError('NOT_FOUND');
    const choice = this.#choose(row, format);
    if (!choice) throw new CvStorageError('PDF_UNAVAILABLE');
    let bytes: Buffer;
    try { bytes = await readFile(this.pathFor(choice.key)); } catch { throw new CvStorageError('NOT_FOUND'); }
    return { bytes, fileName: choice.fileName, mimeType: choice.mimeType };
  }

  /**
   * Copies an owned CV into a private temporary folder for a form upload that the user approved. Applications use the
   * PDF: a Word upload's PDF copy when there is one (layout survives every portal), else the file as uploaded.
   * Production only releases files that passed the malware scan. The caller must run the returned cleanup.
   */
  async copyForUpload(userId: string, tenantId: string, documentId: string): Promise<{ path: string; cleanup: () => Promise<void> } | null> {
    const row = await this.#owned(userId, tenantId, documentId);
    if (!row) return null;
    const choice = this.#choose(row, 'pdf') ?? this.#choose(row, 'original');
    if (!choice) return null;
    const directory = await mkdtemp(join(tmpdir(), 'jobpilot-upload-'));
    await chmod(directory, 0o700);
    const path = join(directory, choice.fileName);
    await copyFile(this.pathFor(choice.key), path);
    await chmod(path, 0o600);
    return { path, cleanup: () => rm(directory, { recursive: true, force: true }) };
  }

  async #owned(userId: string, tenantId: string, documentId: string): Promise<OwnedRow | null> {
    const row = await this.database.queryOne<OwnedRow>(
      `SELECT storage_key AS "storageKey", original_name AS "originalName", scan_status AS "scanStatus", mime_type AS "mimeType",
        pdf_storage_key AS "pdfStorageKey" FROM cv_documents WHERE id=$1 AND user_id=$2 AND tenant_id=$3`,
      [documentId,userId,tenantId]);
    if (!row) return null;
    // Production never hands out a file that did not pass the scan; development also allows UNSCANNED_DEV.
    if (row.scanStatus !== 'CLEAN' && (this.production || row.scanStatus !== 'UNSCANNED_DEV')) return null;
    return row;
  }

  #choose(row: OwnedRow, format: 'pdf' | 'original'): { key: string; fileName: string; mimeType: string } | null {
    if (format === 'original') return { key: row.storageKey, fileName: safeFileName(row.originalName, extname(row.storageKey)), mimeType: row.mimeType };
    if (row.mimeType === PDF) return { key: row.storageKey, fileName: safeFileName(row.originalName, '.pdf'), mimeType: PDF };
    return row.pdfStorageKey ? { key: row.pdfStorageKey, fileName: safeFileName(row.originalName, '.pdf'), mimeType: PDF } : null;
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


interface OwnedRow { storageKey: string; originalName: string; scanStatus: string; mimeType: string; pdfStorageKey: string | null }

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** A file name safe for a download header and a form's upload field: letters, digits, spaces, . _ - only. */
function safeFileName(originalName: string, extension: string): string {
  return `${basename(originalName, extname(originalName)).replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 80) || 'CV'}${extension}`;
}
const pdfName = (originalName: string) => safeFileName(originalName, '.pdf');

/** Word 97-2003 (.doc): an OLE2 compound file holding a "WordDocument" stream (not an old Excel or PowerPoint file). */
function isWord97Buffer(bytes: Buffer): boolean {
  const OLE2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  return bytes.length >= 512 && bytes.subarray(0, 8).equals(OLE2) && bytes.includes(Buffer.from('WordDocument', 'utf16le'));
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

/**
 * Fill the resume from an uploaded CV (docs/features/cv-import.md). Rules only: no AI, nothing leaves the server.
 *
 * preview(): reads the CV, parses it and compares it with the resume. Saves nothing.
 * apply():   parses the CV again on the server (the browser's copy of the preview is never trusted), merges it with the
 *            user's choices, and saves with the resume version the user reviewed, so a change made meanwhile on another
 *            device is not overwritten (409, review again).
 */
import type { CvStorageService } from '../../storage/src/cv-storage.ts';
import { CvStorageError } from '../../storage/src/cv-storage.ts';
import type { ResumeService, StoredResume } from '../../resume/src/resume-service.ts';
import type { Resume } from '../../resume/src/resume.ts';
import { extractCvLines, CvTextUnreadableError } from './extract-lines.ts';
import { parseCv, type CvLine, type ParseReport } from './parse-cv.ts';
import { compareSections, defaultChoices, mergeResume, type ImportChoices, type SectionSummary } from './merge.ts';

const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export type CvImportErrorCode = 'NOT_FOUND' | 'NO_TEXT' | 'UNREADABLE' | 'NEEDS_PDF' | 'NOTHING_FOUND';
export class CvImportError extends Error {
  readonly code: CvImportErrorCode;
  constructor(code: CvImportErrorCode) { super(code); this.name = 'CvImportError'; this.code = code; }
}

export interface CvImportPreview {
  source: { id: string; name: string };
  /** The resume version this preview was made against; send it back with apply. 0 = no resume yet. */
  version: number;
  current: Resume | null;
  proposed: Resume;
  sections: SectionSummary[];
  choices: ImportChoices;
  report: ParseReport;
}

export class CvImportService {
  readonly #files: Pick<CvStorageService, 'read'>;
  readonly #resumes: Pick<ResumeService, 'get' | 'put'>;
  readonly #extract: typeof extractCvLines;

  constructor(files: Pick<CvStorageService, 'read'>, resumes: Pick<ResumeService, 'get' | 'put'>, extract: typeof extractCvLines = extractCvLines) {
    this.#files = files; this.#resumes = resumes; this.#extract = extract;
  }

  async preview(userId: string, tenantId: string, cvId: string): Promise<CvImportPreview> {
    const { proposed, report, name } = await this.#parse(userId, tenantId, cvId);
    const stored = await this.#resumes.get(userId, tenantId);
    const current = stored?.resume ?? null;
    return {
      source: { id: cvId, name }, version: stored?.version ?? 0, current, proposed,
      sections: compareSections(current, proposed), choices: defaultChoices(current, proposed), report,
    };
  }

  async apply(userId: string, tenantId: string, cvId: string, choices: ImportChoices, version: number): Promise<StoredResume> {
    const { proposed } = await this.#parse(userId, tenantId, cvId);
    const stored = await this.#resumes.get(userId, tenantId);
    // ResumeService.put checks `version` against the saved one inside its transaction.
    return this.#resumes.put(userId, tenantId, mergeResume(stored?.resume ?? null, proposed, choices), version);
  }

  /** The uploaded CV read as a resume draft, without saving anything (used to tailor applications when no resume is saved). */
  async read(userId: string, tenantId: string, cvId: string): Promise<{ resume: Resume; report: ParseReport }> {
    const { proposed, report } = await this.#parse(userId, tenantId, cvId);
    return { resume: proposed, report };
  }

  async #parse(userId: string, tenantId: string, cvId: string): Promise<{ proposed: Resume; report: ParseReport; name: string }> {
    let original;
    try { original = await this.#files.read(userId, tenantId, cvId, 'original'); }
    catch (error) { if (error instanceof CvStorageError) throw new CvImportError('NOT_FOUND'); throw error; }
    let lines: CvLine[];
    try {
      if (original.mimeType === PDF) lines = await this.#extract(original.bytes, 'pdf');
      else if (original.mimeType === DOCX) lines = await this.#docxWithFallback(userId, tenantId, cvId, original.bytes);
      else lines = await this.#extract(await this.#pdfCopy(userId, tenantId, cvId), 'pdf'); // .doc: read its PDF copy
    } catch (error) {
      if (error instanceof CvTextUnreadableError) throw new CvImportError(error.reason === 'NO_TEXT' ? 'NO_TEXT' : 'UNREADABLE');
      throw error;
    }
    const { resume, report } = parseCv(lines);
    const found = Object.keys(resume).filter((key) => key !== 'basics').length + Object.keys(resume.basics ?? {}).length;
    if (!found) throw new CvImportError('NOTHING_FOUND');
    return { proposed: resume, report, name: original.fileName };
  }

  /** DOCX through Mammoth; text boxes and some templates hide text from it, so fall back to the PDF copy when thin. */
  async #docxWithFallback(userId: string, tenantId: string, cvId: string, bytes: Buffer): Promise<CvLine[]> {
    let lines: CvLine[] = [];
    try { lines = await this.#extract(bytes, 'docx'); } catch (error) { if (!(error instanceof CvTextUnreadableError)) throw error; }
    if (lines.length >= 8) return lines;
    try { return await this.#extract(await this.#pdfCopy(userId, tenantId, cvId), 'pdf'); }
    catch (error) { if (lines.length) return lines; throw error; }
  }

  async #pdfCopy(userId: string, tenantId: string, cvId: string): Promise<Buffer> {
    try { return (await this.#files.read(userId, tenantId, cvId, 'pdf')).bytes; }
    catch (error) {
      if (error instanceof CvStorageError && error.code === 'PDF_UNAVAILABLE') throw new CvImportError('NEEDS_PDF');
      if (error instanceof CvStorageError) throw new CvImportError('NOT_FOUND');
      throw error;
    }
  }
}

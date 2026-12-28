/**
 * Fill the resume from an uploaded CV (docs/features/cv-import.md). Rules by default; the AI model only when the user asks
 * for it on the review screen (then the CV's text goes to their AI provider).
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
import { CvTextUnreadableError, readCv, type CvLine, type ParseReport, type ReadCv } from './read-cv.ts';
import { aiParseCv } from './ai-parse.ts';
import { aiFor, GenerationUnavailableError, type GeneratorConfig } from '../../generation/src/text-generation.ts';
import { compareSections, defaultChoices, mergeResume, type ImportChoices, type SectionSummary } from './merge.ts';

const PDF = 'application/pdf';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export type CvImportErrorCode = 'NOT_FOUND' | 'NO_TEXT' | 'UNREADABLE' | 'NEEDS_PDF' | 'NOTHING_FOUND' | 'AI_READ_EXPIRED';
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
  /** Who read the CV. RULES with a problem: the AI read was asked for and failed. aiAvailable: offer "Read it again with AI". */
  reader: { kind: 'AI' | 'RULES'; problem?: string; aiAvailable: boolean };
}

/** An AI read kept for apply, so the user saves what they reviewed and the model is not paid twice. */
const AI_READ_TTL_MS = 30 * 60_000;

export class CvImportService {
  readonly #files: Pick<CvStorageService, 'read'>;
  readonly #resumes: Pick<ResumeService, 'get' | 'put'>;
  readonly #readCv: typeof readCv;
  readonly #ai: GeneratorConfig | null;
  // shortcut: in-process cache, so apply after an AI preview needs the same process; move to the store when the API runs on several nodes.
  readonly #aiReads = new Map<string, { resume: Resume; report: ParseReport; at: number }>();

  constructor(files: Pick<CvStorageService, 'read'>, resumes: Pick<ResumeService, 'get' | 'put'>, read: typeof readCv = readCv,
    ai: GeneratorConfig | null = null) {
    this.#files = files; this.#resumes = resumes; this.#readCv = read; this.#ai = ai;
  }

  /** useAi: the user asked for an AI read and was told the CV's text goes to their AI provider. */
  async preview(userId: string, tenantId: string, cvId: string, useAi = false): Promise<CvImportPreview> {
    const ai = await aiFor(this.#ai, userId);
    let reader: CvImportPreview['reader'] = { kind: 'RULES', aiAvailable: Boolean(ai) };
    const parsed = await this.#parse(userId, tenantId, cvId, async (lines, rules) => {
      if (!useAi) return rules;
      if (!ai) { reader = { ...reader, problem: 'No AI model is set up, so the CV was read with rules.' }; return rules; }
      try {
        const { resume, notImported } = await aiParseCv(ai, lines, userId);
        const read = { resume, report: { ...rules.report, unplaced: notImported.length, notImported } };
        this.#rememberAiRead(userId, cvId, read);
        reader = { ...reader, kind: 'AI' };
        return read;
      } catch (error) {
        // Out of budget says whose limit and when it resets; anything else is a plain "unavailable".
        const problem = error instanceof GenerationUnavailableError && error.reason === 'BUDGET_EXHAUSTED' ? error.message : 'The AI read failed, so the CV was read with rules.';
        reader = { ...reader, problem };
        return rules;
      }
    });
    const { proposed, report, name } = parsed;
    const stored = await this.#resumes.get(userId, tenantId);
    const current = stored?.resume ?? null;
    return {
      source: { id: cvId, name }, version: stored?.version ?? 0, current, proposed,
      sections: compareSections(current, proposed), choices: defaultChoices(current, proposed), report, reader,
    };
  }

  /** useAi: apply the AI read the user reviewed; when it has expired, refuse: anything else would save a read they never saw. */
  async apply(userId: string, tenantId: string, cvId: string, choices: ImportChoices, version: number, useAi = false): Promise<StoredResume> {
    const remembered = useAi ? this.#aiReads.get(`${userId}:${cvId}`) : undefined;
    const fresh = remembered && Date.now() - remembered.at < AI_READ_TTL_MS ? remembered : undefined;
    if (useAi && !fresh) throw new CvImportError('AI_READ_EXPIRED');
    const proposed = fresh?.resume ?? (await this.#parse(userId, tenantId, cvId)).proposed;
    const stored = await this.#resumes.get(userId, tenantId);
    // ResumeService.put checks `version` against the saved one inside its transaction.
    return this.#resumes.put(userId, tenantId, mergeResume(stored?.resume ?? null, proposed, choices), version);
  }

  /** The uploaded CV read as a resume draft, without saving anything (used to tailor applications when no resume is saved). */
  async read(userId: string, tenantId: string, cvId: string): Promise<{ resume: Resume; report: ParseReport }> {
    const { proposed, report } = await this.#parse(userId, tenantId, cvId);
    return { resume: proposed, report };
  }

  /**
   * The CV check's ATS reading (docs/features/cv-check.md): what a parser gets from the uploaded file, its text
   * included. Finding nothing is a result here, not an error.
   */
  async readForCheck(userId: string, tenantId: string, cvId: string): Promise<{ lines: CvLine[]; resume: Resume; report: ParseReport; fileName: string }> {
    const { proposed, report, name, lines } = await this.#parse(userId, tenantId, cvId, undefined, true);
    return { lines, resume: proposed, report, fileName: name };
  }

  #rememberAiRead(userId: string, cvId: string, read: { resume: Resume; report: ParseReport }): void {
    const now = Date.now();
    for (const [key, entry] of this.#aiReads) if (now - entry.at >= AI_READ_TTL_MS) this.#aiReads.delete(key);
    this.#aiReads.set(`${userId}:${cvId}`, { ...read, at: now });
  }

  async #parse(userId: string, tenantId: string, cvId: string,
    reread?: (lines: CvLine[], rules: { resume: Resume; report: ParseReport }) => Promise<{ resume: Resume; report: ParseReport }>,
    allowEmpty = false): Promise<{ proposed: Resume; report: ParseReport; name: string; lines: CvLine[] }> {
    let original;
    try { original = await this.#files.read(userId, tenantId, cvId, 'original'); }
    catch (error) { if (error instanceof CvStorageError) throw new CvImportError('NOT_FOUND'); throw error; }
    let rules: ReadCv;
    try {
      if (original.mimeType === PDF) rules = await this.#readCv(original.bytes, 'pdf');
      else if (original.mimeType === DOCX) rules = await this.#docxWithFallback(userId, tenantId, cvId, original.bytes);
      else rules = await this.#readCv(await this.#pdfCopy(userId, tenantId, cvId), 'pdf'); // .doc: read its PDF copy
    } catch (error) {
      if (error instanceof CvTextUnreadableError) throw new CvImportError(error.reason === 'NO_TEXT' ? 'NO_TEXT' : 'UNREADABLE');
      throw error;
    }
    const { resume, report } = reread ? await reread(rules.lines, rules) : rules;
    const found = Object.keys(resume).filter((key) => key !== 'basics').length + Object.keys(resume.basics ?? {}).length;
    if (!found && !allowEmpty) throw new CvImportError('NOTHING_FOUND');
    return { proposed: resume, report, name: original.fileName, lines: rules.lines };
  }

  /** DOCX through Mammoth; text boxes and some templates hide text from it, so fall back to the PDF copy when thin. */
  async #docxWithFallback(userId: string, tenantId: string, cvId: string, bytes: Buffer): Promise<ReadCv> {
    let word: ReadCv | null = null;
    try { word = await this.#readCv(bytes, 'docx'); } catch (error) { if (!(error instanceof CvTextUnreadableError)) throw error; }
    if (word && word.lines.length >= 8) return word;
    try { return await this.#readCv(await this.#pdfCopy(userId, tenantId, cvId), 'pdf'); }
    catch (error) { if (word) return word; throw error; }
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

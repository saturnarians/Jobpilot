/**
 * Reads a CV file with the Python reader (services/brain/jobpilot_brain/cv_text.py and cv_parse.py): its text lines and
 * a JSON Resume draft, by rules only. Each file is read in its own process with memory and time limits
 * (docs/features/cv-import.md).
 */
import { PythonTimeoutError, runPython } from '../../brain/src/run-python.ts';
import { parseResume, type Resume } from '../../resume/src/resume.ts';

/** One visual line of the CV. `size` is the font size when known, else 0. */
export interface CvLine { text: string; size: number }

export interface ParseReport {
  /** Lines found under each section heading (header lines are counted as "basics"). */
  sections: Partial<Record<'basics' | 'summary' | 'work' | 'education' | 'skills' | 'projects' | 'certificates' | 'languages' | 'other', number>>;
  /** Lines the rules could not place anywhere useful (sections JobPilot does not keep are not counted). */
  unplaced: number;
  /** Headings were found: without any, only the header details can be read. */
  headingsFound: number;
  /** The CV's own lines that went nowhere (sections JobPilot does not keep included), for the review screen. */
  notImported: string[];
}

export interface ReadCv { lines: CvLine[]; resume: Resume; report: ParseReport }

export class CvTextUnreadableError extends Error {
  readonly reason: 'TIMEOUT' | 'FAILED' | 'NO_TEXT';
  constructor(reason: 'TIMEOUT' | 'FAILED' | 'NO_TEXT') { super(`CV text could not be read: ${reason}`); this.name = 'CvTextUnreadableError'; this.reason = reason; }
}

export async function readCv(bytes: Buffer, kind: 'pdf' | 'docx', timeoutMs = 15_000): Promise<ReadCv> {
  let answer: (ReadCv & { error?: undefined }) | { error: 'FAILED' | 'NO_TEXT' };
  try { answer = await runPython(`cv-${kind}`, bytes, timeoutMs) as typeof answer; }
  catch (error) { if (error instanceof PythonTimeoutError) throw new CvTextUnreadableError('TIMEOUT'); throw error; }
  if (answer.error !== undefined) throw new CvTextUnreadableError(answer.error);
  return { ...answer, resume: safeResume(answer.resume) };
}

/** Drops anything the validator would refuse (e.g. a link it cannot parse) field by field, never the whole draft. */
export function safeResume(draft: Resume): Resume {
  try { return parseResume(draft); } catch { /* fall through to field-by-field */ }
  const keep: Resume = {};
  for (const key of Object.keys(draft) as Array<keyof Resume>) {
    try { Object.assign(keep, parseResume({ ...keep, [key]: draft[key] })); } catch { /* drop that section */ }
  }
  return parseResume(keep);
}

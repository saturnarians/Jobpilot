/**
 * The CV and cover letter JobPilot sends with an application, made for that job (docs/features/tailored-applications.md).
 * Automatic: no button. Used by every server fill (web, pipeline, Telegram, MCP) and by the extension's cover letter.
 *
 * Source, in order: the saved resume (typed, or imported from a CV); else the uploaded CV read on the fly, but only
 * when it reads cleanly (a name, at least two headings, work or education found), so a badly read CV is never sent
 * in place of the user's own file. Without either, the caller attaches the uploaded CV as it is.
 *
 * Off only if the operator sets JOBPILOT_TAILORED_APPLICATIONS=false.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toPdf } from '../../documents/src/document-export.ts';
import type { Resume } from '../../resume/src/resume.ts';
import type { CvImportService } from '../../cv-import/src/cv-import-service.ts';
import type { RewordCv } from './cv-rewording.ts';
import { cvFileName, renderCv, tailorResume, writeCoverLetter, type ProfileFact, type TailorJob } from '../../tailoring/src/tailor.ts';

export interface TailoredMaterials {
  cv: { bytes: Buffer; fileName: string; text: string };
  coverLetter: string;
  /** Where the content came from: the saved resume, or the uploaded CV read for this application. */
  source: 'RESUME' | 'UPLOADED_CV';
}

export interface TailoringDeps {
  resumes: { get(userId: string, tenantId: string): Promise<{ resume: Resume } | null> };
  cvReader: Pick<CvImportService, 'read'>;
  /** Words the chosen points with AI, checked word by word (cv-rewording.ts). Without it they stay as the user wrote them. */
  reword?: RewordCv;
}

export const tailoringEnabled = (env: Record<string, string | undefined> = process.env) => env.JOBPILOT_TAILORED_APPLICATIONS !== 'false';

const hasContent = (resume: Resume | undefined): resume is Resume => Boolean(resume && ((resume.work?.length ?? 0) + (resume.education?.length ?? 0) + (resume.skills?.length ?? 0) > 0));

export async function tailoredMaterials(deps: TailoringDeps, input: {
  userId: string; tenantId: string; job: TailorJob | null | undefined; facts: ProfileFact[]; cvDocumentId?: string | null;
}): Promise<TailoredMaterials | null> {
  if (!input.job || !(input.job.title || input.job.description)) return null;
  let resume = (await deps.resumes.get(input.userId, input.tenantId))?.resume;
  let source: TailoredMaterials['source'] = 'RESUME';
  if (!hasContent(resume) && input.cvDocumentId) {
    try {
      const read = await deps.cvReader.read(input.userId, input.tenantId, input.cvDocumentId);
      const clean = Boolean(read.resume.basics?.name) && read.report.headingsFound >= 2 && ((read.resume.work?.length ?? 0) + (read.resume.education?.length ?? 0)) > 0;
      if (clean) { resume = read.resume; source = 'UPLOADED_CV'; }
    } catch { /* unreadable or a scan: the uploaded file is attached as it is */ }
  }
  if (!hasContent(resume)) return null;
  const tailored = tailorResume(resume, input.facts, input.job);
  if (deps.reword) {
    const entries = [...(tailored.resume.work ?? []), ...(tailored.resume.projects ?? [])];
    const worded = await deps.reword({ userId: input.userId, tenantId: input.tenantId, job: input.job, points: entries.flatMap((entry) => entry.highlights ?? []) });
    let next = 0;
    for (const entry of entries) if (entry.highlights) entry.highlights = entry.highlights.map(() => worded[next++]!);
  }
  const text = renderCv(tailored);
  return { cv: { bytes: toPdf(text), fileName: cvFileName(tailored.resume), text }, coverLetter: writeCoverLetter(tailored, input.job), source };
}

/** Writes the tailored CV to a private temporary folder for a form upload. The caller must run cleanup. */
export function tailoredCvFile(cv: TailoredMaterials['cv']): { path: string; cleanup: () => Promise<void> } {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-tailored-'));
  chmodSync(directory, 0o700);
  const path = join(directory, cv.fileName);
  writeFileSync(path, cv.bytes, { mode: 0o600 });
  return { path, cleanup: async () => { rmSync(directory, { recursive: true, force: true }); } };
}

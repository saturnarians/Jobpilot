/**
 * CV check for one user (docs/features/cv-check.md): the general score, the match with one job, and the ATS reading
 * of the generated CV or an uploaded file. Reads only; nothing here changes the resume.
 */
import type { CvImportService } from '../../cv-import/src/cv-import-service.ts';
import { readCv as readCvFile, type ReadCv } from '../../cv-import/src/read-cv.ts';
import { toPdf } from '../../documents/src/document-export.ts';
import type { InstantApplyService } from '../../instant-apply/src/instant-apply-service.ts';
import type { ApiPersistence } from '../../persistence/src/api-persistence.ts';
import type { ResumeService } from '../../resume/src/resume-service.ts';
import type { Resume } from '../../resume/src/resume.ts';
import { renderCv, tailorResume } from '../../tailoring/src/tailor.ts';
import { compareRead, type AtsRead } from './ats.ts';
import { checkCv, type CvCheck } from './check.ts';
import { jobRelevancy, type Relevancy, type RelevancyJob } from './relevancy.ts';

export class CvCheckError extends Error {
  readonly code: 'NO_RESUME' | 'NOT_FOUND' | 'UNREADABLE';
  constructor(code: CvCheckError['code'], message: string) { super(message); this.code = code; this.name = 'CvCheckError'; }
}

export interface CvCheckDeps {
  resumes: Pick<ResumeService, 'get'>;
  persistence: Pick<ApiPersistence, 'getJob'>;
  sessions: Pick<InstantApplyService, 'getSession'>;
  cvImport: Pick<CvImportService, 'readForCheck'>;
  /** The Python reader; replaceable in tests. */
  readCv?: (bytes: Buffer, kind: 'pdf' | 'docx') => Promise<ReadCv>;
  now?: () => Date;
}

const hasContent = (resume: Resume | undefined): resume is Resume => Boolean(resume && (resume.basics?.name || resume.work?.length || resume.skills?.length || resume.education?.length));

export class CvCheckService {
  readonly #deps: CvCheckDeps;
  constructor(deps: CvCheckDeps) { this.#deps = deps; }

  async #resume(userId: string, tenantId: string): Promise<Resume> {
    const resume = (await this.#deps.resumes.get(userId, tenantId))?.resume;
    if (!hasContent(resume)) throw new CvCheckError('NO_RESUME', 'Add your resume first: the check reads what you entered on the Resume pages.');
    return resume;
  }

  async check(userId: string, tenantId: string): Promise<CvCheck> {
    return checkCv(await this.#resume(userId, tenantId), (this.#deps.now ?? (() => new Date()))());
  }

  /** The match with a job from the listings (jobId) or a job you opened (sessionId). */
  async forJob(userId: string, tenantId: string, target: { jobId?: string; sessionId?: string }): Promise<Relevancy & { job: { title: string; company: string | null } }> {
    const resume = await this.#resume(userId, tenantId);
    let job: (RelevancyJob & { company: string | null }) | null = null;
    if (target.sessionId) {
      const session = await this.#deps.sessions.getSession(target.sessionId, userId, tenantId);
      if (session?.job) job = { title: session.job.title ?? '', description: session.job.description, requirements: session.job.requirements, company: session.job.company ?? null };
    } else if (target.jobId) {
      const row = await this.#deps.persistence.getJob(target.jobId);
      if (row) job = { title: String(row.title ?? ''), description: typeof row.description === 'string' ? row.description : null, company: typeof row.company === 'string' ? row.company : null };
    }
    if (!job?.title) throw new CvCheckError('NOT_FOUND', 'Job not found.');
    return { ...jobRelevancy(resume, job), job: { title: job.title, company: job.company } };
  }

  /**
   * What a parser reads. Without `cvId`: the CV JobPilot generates from your resume and attaches. With it: your
   * uploaded file, compared with your resume.
   */
  async ats(userId: string, tenantId: string, cvId?: string): Promise<AtsRead> {
    const resume = await this.#resume(userId, tenantId);
    if (cvId) {
      let read;
      try { read = await this.#deps.cvImport.readForCheck(userId, tenantId, cvId); }
      catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'NOT_FOUND') throw new CvCheckError('NOT_FOUND', 'CV file not found.');
        if (code === 'NO_TEXT' || code === 'UNREADABLE') throw new CvCheckError('UNREADABLE', code === 'NO_TEXT'
          ? 'No text could be read from this file: an ATS sees an empty CV. Upload the PDF or Word file you made it from, not a scan.'
          : 'This file could not be read. An ATS may fail on it too: save it again as a PDF and upload that.');
        throw error;
      }
      return compareRead(resume, read, 'UPLOADED', read.fileName);
    }
    const pdf = toPdf(renderCv(tailorResume(resume, [], { title: '', description: '' })));
    let read: ReadCv;
    try { read = await (this.#deps.readCv ?? readCvFile)(pdf, 'pdf'); }
    catch { throw new CvCheckError('UNREADABLE', 'The CV could not be read back right now. Try again in a minute.'); }
    return compareRead(resume, read, 'GENERATED', null);
  }
}

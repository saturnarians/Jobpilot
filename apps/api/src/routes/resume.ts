/** Routes: resume. Each function returns NEXT when the request is not one of its routes. */
import { ResumeConflictError } from '../../../../packages/resume/src/resume-service.ts';
import { ResumeValidationError } from '../../../../packages/resume/src/resume.ts';
import { cvImport, resumes } from '../composition.ts';
import { CvImportError, type CvImportErrorCode } from '../../../../packages/cv-import/src/cv-import-service.ts';
import { readChoices } from '../../../../packages/cv-import/src/merge.ts';
import { rateLimit, send, readJson } from '../http/http.ts';
import { exportContentTypes, exportFormats, toDocx, toPdf, type ExportFormat } from '../../../../packages/documents/src/document-export.ts';
import { renderBaseCv } from '../../../../packages/tailoring/src/tailor.ts';
import type { Resume } from '../../../../packages/resume/src/resume.ts';

/** "Adébáyọ̀ Ọlá" → "Adebayo-Ola-CV": ASCII only, so every browser and email client keeps the name. */
export function cvFileName(resume: Resume, format: ExportFormat): string {
  const name = (resume.basics?.name ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `${name ? `${name}-` : ''}CV.${format}`;
}
import { NEXT, type AuthedContext } from './context.ts';

const IMPORT_ERRORS: Record<CvImportErrorCode, [number, string]> = {
  NOT_FOUND: [404, 'CV document not found.'],
  NO_TEXT: [422, 'This CV has no readable text: it looks like a scan or a picture. Upload the PDF or Word file you made it from.'],
  UNREADABLE: [422, 'This CV could not be read. Try saving it again as a PDF and uploading that.'],
  NEEDS_PDF: [409, 'This .doc file has no PDF copy to read from. Upload it again, or upload a PDF or .docx.'],
  NOTHING_FOUND: [422, 'No resume details were found in this CV. Check that it has headings such as Experience and Education.'],
  AI_READ_EXPIRED: [409, 'The AI read of this CV has expired and nothing was saved. Read the CV again and review it.'],
};

export async function resumeRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  // Fill the resume from an uploaded CV: preview saves nothing; apply saves with the version that was reviewed.
  if ((url.pathname === '/api/v1/resume/import/preview' || url.pathname === '/api/v1/resume/import/apply') && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
    if (!await rateLimit(response, `resume-import:${tenantId}:${userId}`, 30, 60 * 60_000)) return;
    const body = await readJson(request, 10_000);
    const cvId = typeof body.cvId === 'string' && body.cvId.length <= 100 ? body.cvId : '';
    if (!cvId) return send(response, 400, { error: { code: 'VALIDATION', message: 'Choose a CV to read.' } });
    try {
      if (url.pathname.endsWith('/preview')) return send(response, 200, { data: await cvImport.preview(userId, tenantId, cvId, body.useAi === true) });
      if (!Number.isInteger(body.version) || Number(body.version) < 0) return send(response, 400, { error: { code: 'VALIDATION', message: 'Send the resume version you reviewed.' } });
      return send(response, 200, { data: await cvImport.apply(userId, tenantId, cvId, readChoices(body.choices), Number(body.version), body.useAi === true) });
    } catch (error) {
      if (error instanceof CvImportError) { const [status, message] = IMPORT_ERRORS[error.code]; return send(response, status, { error: { code: error.code, message } }); }
      if (error instanceof ResumeConflictError) return send(response, 409, { error: { code: 'CONFLICT', message: 'Your resume changed since this preview. Review it again.', currentVersion: error.currentVersion } });
      if (error instanceof ResumeValidationError) return send(response, 400, { error: { code: 'VALIDATION', message: error.message } });
      throw error;
    }
  }

  // Structured resume (JSON Resume). PUT requires the version being replaced, so devices cannot overwrite each other.
  if (url.pathname === '/api/v1/resume' || url.pathname === '/api/v1/resume/export') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
    if (method === 'GET' && url.pathname === '/api/v1/resume/export') {
      const format = url.searchParams.get('format') ?? 'json';
      if (format !== 'json' && !exportFormats.includes(format as ExportFormat)) return send(response, 400, { error: { code: 'VALIDATION', message: 'format must be json, docx or pdf.' } });
      const stored = await resumes.get(userId, tenantId);
      if (!stored) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'No resume saved yet.' } });
      // Word or PDF: the same one-column CV JobPilot attaches to applications, from the resume as saved now.
      if (format !== 'json') {
        if (!await rateLimit(response, `resume-download:${tenantId}:${userId}`, 60, 60 * 60_000)) return;
        const text = renderBaseCv(stored.resume);
        const file = format === 'docx' ? toDocx(text) : toPdf(text);
        response.writeHead(200, { 'content-type': exportContentTypes[format as ExportFormat], 'content-length': String(file.length),
          'content-disposition': `attachment; filename="${cvFileName(stored.resume, format as ExportFormat)}"`, 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
        return response.end(file);
      }
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': 'attachment; filename="resume.json"', 'cache-control': 'private, no-store' });
      return response.end(JSON.stringify({ $schema: 'https://raw.githubusercontent.com/jsonresume/resume-schema/v1.0.0/schema.json', ...stored.resume }, null, 2));
    }
    if (method === 'GET') return send(response, 200, { data: await resumes.get(userId, tenantId) });
    if (method === 'DELETE') return send(response, 200, { data: { deleted: await resumes.delete(userId, tenantId) } });
    if (method === 'PUT') {
      if (!await rateLimit(response, `resume:${tenantId}:${userId}`, 60, 60 * 60_000)) return;
      const body = await readJson(request, 220_000);
      const expectedVersion = Number.isInteger(body.expectedVersion) ? Number(body.expectedVersion) : undefined;
      try {
        return send(response, 200, { data: await resumes.put(userId, tenantId, body.resume, expectedVersion) });
      } catch (error) {
        if (error instanceof ResumeValidationError) return send(response, 400, { error: { code: 'VALIDATION', message: error.message } });
        if (error instanceof ResumeConflictError) return send(response, 409, { error: { code: 'CONFLICT', message: error.message, currentVersion: error.currentVersion } });
        throw error;
      }
    }
  }

  return NEXT;
}

/** Routes: materials. Each function returns NEXT when the request is not one of its routes. */
import { exportContentTypes, exportFormats, toDocx, toPdf, type ExportFormat } from '../../../../packages/documents/src/document-export.ts';
import { store, persistence } from '../composition.ts';
import { send, readJson } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function materialRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  if (url.pathname === '/api/v1/materials' && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Materials require an authenticated account.' } });
    const rows = await persistence.listMaterials(userId, tenantId) as any[];
    return send(response, 200, { data: rows.map((row) => ({ ...row, claims: JSON.parse(row.claimsJson), warnings: JSON.parse(row.warningsJson),
      sourceFactIds: JSON.parse(row.sourceFactIdsJson), claimsJson: undefined, warningsJson: undefined, sourceFactIdsJson: undefined })) });
  }

  const materialReview = url.pathname.match(/^\/api\/v1\/materials\/([^/]+)\/review$/);
  if (materialReview && method === 'PATCH') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Review requires an authenticated account.' } });
    const body = await readJson(request);
    const reviewStatus = body.status === 'APPROVED' || body.status === 'REJECTED' ? body.status : null;
    if (!reviewStatus) return send(response, 400, { error: { code: 'VALIDATION', message: 'status must be APPROVED or REJECTED.' } });
    const updated = await persistence.updateMaterialReview(decodeURIComponent(materialReview[1]), userId, tenantId, reviewStatus, new Date().toISOString());
    if (!updated) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Draft not found.' } });
    return send(response, 200, { data: { id: decodeURIComponent(materialReview[1]), reviewStatus } });
  }

  const materialExport = url.pathname.match(/^\/api\/v1\/materials\/([^/]+)\/export$/);
  if (materialExport && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Export requires an authenticated account.' } });
    const format = url.searchParams.get('format');
    if (!exportFormats.includes(format as ExportFormat)) return send(response, 400, { error: { code: 'VALIDATION', message: 'format must be docx or pdf.' } });
    const material = await persistence.getMaterialForExport(decodeURIComponent(materialExport[1]), userId, tenantId);
    if (!material) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Draft not found.' } });
    // Same gate as the employer handoff: nothing leaves the app until the user approves it.
    if (material.reviewStatus !== 'APPROVED') return send(response, 409, { error: { code: 'MATERIALS_NOT_APPROVED', message: 'Approve this draft before exporting it.', details: { materialIds: [material.id] } } });
    const file = format === 'docx' ? toDocx(material.content) : toPdf(material.content);
    response.statusCode = 200;
    response.setHeader('content-type', exportContentTypes[format as ExportFormat]);
    response.setHeader('content-disposition', `attachment; filename="${material.type.toLowerCase().replace(/_/g, '-')}-${material.id}.${format}"`);
    response.setHeader('cache-control', 'no-store');
    return void response.end(file);
  }

  return NEXT;
}

/** Routes: profile. Each function returns NEXT when the request is not one of its routes. */
import { persistence, cvStorage, candidateProfiles } from '../composition.ts';
import { cryptoRandomId, rateLimit, cleanText, send, readJson, readRaw, MAX_CV_BYTES } from '../http/http.ts';
import { NEXT, type AuthedContext } from './context.ts';

export async function profileRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  const candidateTenantId = tenantId ?? '';
  const candidateProfilePath = url.pathname.startsWith('/api/v1/candidate-profiles')
    || url.pathname === '/api/v1/generation-preference'
    || /^\/api\/v1\/instant-apply\/sessions\/[0-9a-f-]{36}\/(profile|generation-consent)/i.test(url.pathname);
  if (candidateProfilePath && !candidateTenantId) {
    return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Candidate profiles require an authenticated tenant session.' } });
  }
  if (candidateProfilePath && method !== 'GET' && !await rateLimit(response, `candidate-profile-write:${candidateTenantId}:${userId}`, 30, 60_000)) return;
  // Candidate profiles select facts/CVs from the shared library; no profile is chosen implicitly.
  if (url.pathname === '/api/v1/candidate-profiles' && method === 'GET') {
    return send(response, 200, { data: await candidateProfiles.list(userId, candidateTenantId) });
  }
  if (url.pathname === '/api/v1/candidate-profiles' && method === 'POST') {
    const body = await readJson(request);
    return send(response, 201, { data: await candidateProfiles.create(userId, candidateTenantId, body) });
  }
  const profileRoute = url.pathname.match(/^\/api\/v1\/candidate-profiles\/([^/]+)$/);
  if (profileRoute && method === 'GET') return send(response, 200, { data: await candidateProfiles.get(userId, candidateTenantId, decodeURIComponent(profileRoute[1])) });
  if (profileRoute && method === 'PATCH') {
    const body = await readJson(request);
    return send(response, 200, { data: await candidateProfiles.update(userId, candidateTenantId, decodeURIComponent(profileRoute[1]), body) });
  }
  if (profileRoute && method === 'DELETE') return send(response, 200, { data: await candidateProfiles.archive(userId, candidateTenantId, decodeURIComponent(profileRoute[1])) });
  const presentationRoute = url.pathname.match(/^\/api\/v1\/candidate-profiles\/([^/]+)\/facts\/([^/]+)\/confirm-presentation$/);
  if (presentationRoute && method === 'POST') return send(response, 200, { data: await candidateProfiles.confirmPresentation(userId, candidateTenantId, decodeURIComponent(presentationRoute[1]), decodeURIComponent(presentationRoute[2])) });

  if (url.pathname === '/api/v1/generation-preference' && method === 'GET') return send(response, 200, { data: await candidateProfiles.getGenerationPreference(userId, candidateTenantId) });
  if (url.pathname === '/api/v1/generation-preference' && method === 'PATCH') {
    const body = await readJson(request);
    return send(response, 200, { data: await candidateProfiles.setGenerationPreference(userId, candidateTenantId, body) });
  }
  const sessionProfileRoute = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/profile$/i);
  if (sessionProfileRoute && method === 'GET') {
    const snapshot = await candidateProfiles.getSessionProfile(userId, candidateTenantId, sessionProfileRoute[1]);
    if (!snapshot) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'No candidate profile has been selected for this session.' } });
    return send(response, 200, { data: snapshot });
  }
  if (sessionProfileRoute && method === 'POST') {
    const body = await readJson(request);
    return send(response, 200, { data: await candidateProfiles.selectForSession(userId, candidateTenantId, sessionProfileRoute[1], cleanText(body.profileId, 'profileId', 80)) });
  }
  const generationConsentRoute = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/generation-consent(?:\/(revoke))?$/i);
  if (generationConsentRoute && method === 'GET') return send(response, 200, { data: await candidateProfiles.getGenerationConsent(userId, candidateTenantId, generationConsentRoute[1]) });
  if (generationConsentRoute && method === 'POST' && generationConsentRoute[2] === 'revoke') {
    return send(response, 200, { data: await candidateProfiles.revokeGenerationConsent(userId, candidateTenantId, generationConsentRoute[1]) });
  }
  if (generationConsentRoute && method === 'POST') {
    const body = await readJson(request);
    return send(response, 201, { data: await candidateProfiles.grantGenerationConsent(userId, candidateTenantId, generationConsentRoute[1], body) });
  }

  if (method === 'GET' && url.pathname === '/api/v1/profile/facts') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Profile facts require an authenticated account.' } });
    const rows = await persistence.listProfileFacts(userId, tenantId, true);
    return send(response, 200, { data: rows });
  }

  if (method === 'POST' && url.pathname === '/api/v1/profile/facts') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Profile facts require an authenticated account.' } });
    const body = await readJson(request);
    const key = cleanText(body.key, 'key', 80);
    const value = cleanText(body.value, 'value', 2000);
    const source = cleanText(body.source ?? 'user_provided', 'source', 80);
    const now = new Date().toISOString();
    const id = cryptoRandomId();
    const row = await persistence.upsertProfileFact({ id, userId, tenantId, key, value, source, now });
    if (row) await candidateProfiles.refreshProfilesForFact(userId,tenantId,row.id,true);
    return send(response, 201, { data: row });
  }

  return NEXT;
}

export async function profileEvidenceRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  const confirmFact = url.pathname.match(/^\/api\/v1\/profile\/facts\/([^/]+)\/confirm$/);
  if (confirmFact && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Profile facts require an authenticated account.' } });
    // "Verified" means the user confirmed it; any later edit resets it (see the upsert above).
    const factId = decodeURIComponent(confirmFact[1]);
    const row = await persistence.confirmProfileFact(factId, userId, tenantId, new Date().toISOString());
    if (!row) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Profile fact not found.' } });
    await candidateProfiles.refreshProfilesForFact(userId,tenantId,factId);
    return send(response, 200, { data: row });
  }

  if (url.pathname === '/api/v1/profile/cv' && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'CV documents require an authenticated account.' } });
    return send(response, 200, { data: await cvStorage.list(userId, tenantId) });
  }

  if (url.pathname === '/api/v1/profile/cv' && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'CV documents require an authenticated account.' } });
    const bytes = await readRaw(request, MAX_CV_BYTES);
    const name = decodeURIComponent(String(request.headers['x-file-name'] ?? 'resume'));
    // The storage service settles the type from this, the file name and the bytes (some browsers send Word files untyped).
    const document = await cvStorage.upload(userId, tenantId, name, String(request.headers['content-type'] ?? ''), bytes);
    return send(response, 201, { data: document });
  }

  // Download a CV: ?format=pdf (default; a Word upload's PDF copy) or ?format=original (exactly what was uploaded).
  const cvDownload = url.pathname.match(/^\/api\/v1\/profile\/cv\/([^/]+)\/download$/);
  if (cvDownload && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'CV documents require an authenticated account.' } });
    const format = url.searchParams.get('format') === 'original' ? 'original' : 'pdf';
    const file = await cvStorage.read(userId, tenantId, decodeURIComponent(cvDownload[1]), format);
    response.writeHead(200, {
      'content-type': file.mimeType,
      'content-length': String(file.bytes.length),
      // ASCII fallback plus the UTF-8 name (RFC 6266), so names with accents survive.
      'content-disposition': `attachment; filename="${file.fileName.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    });
    return response.end(file.bytes);
  }

  const cvDelete = url.pathname.match(/^\/api\/v1\/profile\/cv\/([^/]+)$/);
  if (cvDelete && method === 'DELETE') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'CV documents require an authenticated account.' } });
    const documentId = decodeURIComponent(cvDelete[1]);
    await cvStorage.delete(userId, tenantId, documentId);
    await candidateProfiles.refreshProfilesForCvDocument(userId,tenantId,documentId);
    return send(response, 200, { data: { deleted: true } });
  }

  return NEXT;
}

/** Routes: jobs. Each function returns NEXT when the request is not one of its routes. */
import { draftApplicationMaterials, scoreJob } from '../../../../packages/matching/src/matching.ts';
import { scoring, persistence, service, aiToday, similarJobs } from '../composition.ts';
import { wordMatchReason } from '../../../../packages/matching/src/roles.ts';
import type { SimilarJob } from '../../../../packages/vector-search/src/similar-jobs.ts';
import { boundedInteger, send, readJson } from '../http/http.ts';
import { TtlCache } from '../http/ttl-cache.ts';
import type { JobSearch, JobSearchResult } from '../../../../packages/persistence/src/api-persistence.ts';
import { readMatchPreferences, withinPlan, saveMaterial } from '../application/drafting.ts';
import { NEXT, type AuthedContext } from './context.ts';

/** The jobs page counts up to this many matches and then shows "1,000+" (docs/operations/load-testing.md#search). */
export const LISTING_COUNT_LIMIT = 1000;
/**
 * The job listing for a search is the same for everyone, so it is shared for 30 s (fit scores are added per user
 * after). New jobs from a collection run appear within 30 s. Size-limited: about 500 different searches.
 */
const listings = new TtlCache<JobSearchResult>({ ttlMs: 30_000, maxEntries: 500 });
/** "Similar to your search" for the same key, shared the same way (docs/features/hybrid-search.md). */
const similarListings = new TtlCache<SimilarJob[]>({ ttlMs: 30_000, maxEntries: 500 });

export async function jobRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  if (url.pathname === '/api/v1/jobs' && method === 'GET') {
    const query = (url.searchParams.get('query') ?? '').trim().slice(0, 100);
    const location = (url.searchParams.get('location') ?? '').trim().slice(0, 100);
    const workMode = (url.searchParams.get('workMode') ?? '').trim().toUpperCase();
    if (workMode && !['REMOTE', 'HYBRID', 'ONSITE', 'UNKNOWN', 'LOCAL'].includes(workMode)) {
      return send(response, 400, { error: { code: 'VALIDATION', message: 'workMode is not recognized.' } });
    }
    const limit = boundedInteger(url.searchParams.get('limit'), 20, 1, 50);
    const offset = boundedInteger(url.searchParams.get('offset'), 0, 0, 10_000);
    // Pay floor (yearly, in one currency) and words to avoid, the same filters a saved search uses.
    const minPayRaw = url.searchParams.get('minPay');
    const minPay = minPayRaw ? Number(minPayRaw) : undefined;
    const payCurrency = (url.searchParams.get('payCurrency') ?? '').trim().toUpperCase();
    if (minPay !== undefined && (!Number.isFinite(minPay) || minPay < 1 || minPay > 100_000_000 || !/^[A-Z]{3}$/.test(payCurrency))) {
      return send(response, 400, { error: { code: 'VALIDATION', message: 'minPay needs a positive yearly amount and a 3-letter payCurrency.' } });
    }
    const exclude = url.searchParams.getAll('exclude').map((word) => word.trim().slice(0, 60)).filter((word) => word.length >= 2).slice(0, 20);
    const includeUnstatedPay = url.searchParams.get('includeUnstatedPay') !== 'false';
    const search: JobSearch = { query, location, workMode, limit, offset, countLimit: LISTING_COUNT_LIMIT,
      ...(minPay !== undefined ? { minPayYearly: minPay, payCurrency, includeUnstatedPay } : {}), ...(exclude.length ? { exclude } : {}) };
    const key = JSON.stringify([query.toLowerCase(), location.toLowerCase(), workMode, limit, offset, search.minPayYearly ?? null,
      search.payCurrency ?? null, search.includeUnstatedPay ?? null, exclude.map((word) => word.toLowerCase())]);
    const { rows, total, totalIsLowerBound = false } = await listings.getOrLoad(key, () => persistence.listJobs(search));
    // Hybrid search: on the first page of a search with words, jobs close in meaning that the words missed.
    // A failing model never breaks the word results: they are returned with similarStatus UNAVAILABLE.
    let similar: SimilarJob[] = [];
    let similarStatus: 'OFF' | 'OK' | 'UNAVAILABLE' = 'OFF';
    const finder = similarJobs;
    if (finder && query && offset === 0) {
      try { similar = await similarListings.getOrLoad(key, () => finder.find(search)); similarStatus = 'OK'; }
      catch { similarStatus = 'UNAVAILABLE'; console.error('Similar jobs are unavailable: the embedding model failed.'); }
    }
    // Why each job came up: the words found, and where (shown on the card).
    const withReason = (row: Record<string, unknown>) => query ? { ...row, matchReason: wordMatchReason(row as never, query) } : row;
    // Signed in: each card gets a fit score: the stored AI score when still valid, otherwise a free word-match
    // estimate (method RULES). fitStatus says why there is none (no resume yet / signed out).
    let fitStatus: 'OK' | 'NO_PROFILE' | 'SIGNED_OUT' = 'SIGNED_OUT';
    let data: Record<string, unknown>[] = rows.map(withReason);
    let similarData: Record<string, unknown>[] = similar;
    if (tenantId) {
      const fits = await scoring.cardScores(userId, tenantId, [...rows, ...similar] as never);
      fitStatus = fits ? 'OK' : 'NO_PROFILE';
      if (fits) {
        data = data.map((row) => ({ ...row, fit: fits.get(String(row.id)) ?? null }));
        similarData = similar.map((row) => ({ ...row, fit: fits.get(row.id) ?? null }));
      }
    }
    // totalIsLowerBound: there are at least `total` matches ("1,000+"); more pages may follow past it.
    const hasMore = totalIsLowerBound ? rows.length === limit : offset + rows.length < total;
    return send(response, 200, { data, fitStatus, ...(tenantId ? { aiToday: await aiToday(userId) } : {}),
      ...(similarStatus === 'OFF' ? {} : { similar: similarData, similarStatus }),
      pagination: { limit, offset, total, totalIsLowerBound, hasMore } });
  }

  if (url.pathname === '/api/v1/jobs/saved' && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Saved jobs require an authenticated account.' } });
    const status = (url.searchParams.get('status') ?? 'SAVED').toUpperCase();
    if (!['SAVED', 'APPLIED', 'DISMISSED'].includes(status)) return send(response, 400, { error: { code: 'VALIDATION', message: 'status is not recognized.' } });
    const rows = await persistence.listSavedJobs(userId, tenantId, status);
    return send(response, 200, { data: rows });
  }

  const savedJobMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/save$/);
  if (savedJobMatch && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Saving jobs requires an authenticated account.' } });
    const jobId = decodeURIComponent(savedJobMatch[1]);
    const saved = await persistence.saveJob(userId, tenantId, jobId, new Date().toISOString());
    if (!saved) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Job not found.' } });
    return send(response, 201, { data: { jobId, status: 'SAVED' } });
  }

  if (savedJobMatch && method === 'PATCH') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Saved jobs require an authenticated account.' } });
    const body = await readJson(request);
    const status = typeof body.status === 'string' ? body.status.toUpperCase() : '';
    if (!['SAVED', 'APPLIED', 'DISMISSED'].includes(status)) return send(response, 400, { error: { code: 'VALIDATION', message: 'status must be SAVED, APPLIED, or DISMISSED.' } });
    const updated = await persistence.updateSavedJob(userId, tenantId, decodeURIComponent(savedJobMatch[1]), status, new Date().toISOString());
    if (!updated) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Saved job not found.' } });
    return send(response, 200, { data: { jobId: decodeURIComponent(savedJobMatch[1]), status } });
  }

  if (savedJobMatch && method === 'DELETE') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Saved jobs require an authenticated account.' } });
    const deleted = await persistence.deleteSavedJob(userId, tenantId, decodeURIComponent(savedJobMatch[1]));
    if (!deleted) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Saved job not found.' } });
    return send(response, 200, { data: { deleted: true } });
  }

  // A logo's address is the hash of its bytes, so a browser may keep it forever.
  const logoMatch = url.pathname.match(/^\/api\/v1\/company-logos\/([0-9a-f]{64})$/);
  if (logoMatch && method === 'GET') {
    const logo = await persistence.getCompanyLogo(logoMatch[1]!);
    if (!logo) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Logo not found.' } });
    response.setHeader('content-type', logo.type);
    response.setHeader('cache-control', 'private, max-age=31536000, immutable');
    response.end(logo.image);
    return;
  }

  const jobMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)$/);
  if (jobMatch && method === 'GET') {
    const row = await persistence.getJob(decodeURIComponent(jobMatch[1]));
    return row ? send(response, 200, { data: row }) : send(response, 404, { error: { code: 'NOT_FOUND', message: 'Job not found.' } });
  }

  const prepareJob = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/prepare$/);
  if (prepareJob && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Preparation requires an authenticated account.' } });
    const body = await readJson(request);
    if (body.consent !== true) return send(response, 400, { error: { code: 'CONSENT_REQUIRED', message: 'Explicit consent is required to prepare a user-guided application.' } });
    const jobId = decodeURIComponent(prepareJob[1]);
    const job = await persistence.getJobForPreparation(jobId) as any;
    if (!job) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Job not found.' } });
    const application = await service.create({ userId, jobTitle: job.title, companyName: job.company }, `prepare:${jobId}`, tenantId);
    const now = new Date().toISOString();
    await persistence.insertApplicationEvent({ applicationId: application.id, userId, tenantId, eventType: 'APPLICATION_PREPARED', metadata: { jobId, adapter: 'manual-web', consent: true, consentScope: 'PREPARE_MATERIALS_AND_OPEN_EMPLOYER_SITE' }, now });
    return send(response, 200, { data: { applicationId: application.id, jobId, status: application.status,
      adapter: 'manual-web', applyUrl: job.applyUrl, sourceUrl: job.sourceUrl, consentRecorded: true,
      nextAction: 'USER_OPENS_EMPLOYER_SITE', automatedSubmission: false,
      notice: 'Review your draft, open the employer site yourself, and submit only after checking every field.' } });
  }

  const matchJob = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/match$/);
  if (matchJob && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Matching requires an authenticated account.' } });
    const job = await persistence.getJobForMatching(decodeURIComponent(matchJob[1])) as any;
    if (!job) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Job not found.' } });
    const facts = await persistence.listProfileFacts(userId, tenantId);
    return send(response, 200, { data: scoreJob(job, facts, readMatchPreferences(await readJson(request))) });
  }

  const draftJob = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)\/draft-materials$/);
  if (draftJob && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Drafting requires an authenticated account.' } });
    if (!await withinPlan(response, userId, tenantId, 'draft')) return;
    const job = await persistence.getJobForMatching(decodeURIComponent(draftJob[1])) as any;
    if (!job) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Job not found.' } });
    const facts = await persistence.listProfileFacts(userId, tenantId);
    const draft = draftApplicationMaterials(job, facts);
    return send(response, 201, { data: await saveMaterial(userId, tenantId, { jobId: job.id }, 'COVER_LETTER', draft.coverLetter, draft) });
  }

  return NEXT;
}

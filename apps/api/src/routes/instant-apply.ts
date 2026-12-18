/** Routes: instant-apply. Each function returns NEXT when the request is not one of its routes. */
import { draftApplicationMaterials, draftTailoredCv, scoreJob } from '../../../../packages/matching/src/matching.ts';
import { persistence, service, candidateProfiles, instantApply, enableInlineTestWorker, sourceSuggestions } from '../composition.ts';
import { rateLimit, cleanText, send, readJson } from '../http/http.ts';
import { assessSessionRequirements, readMatchPreferences, draftWithModelOrTemplate, withinPlan, draftScreeningWithModelOrTemplate, saveMaterial } from '../application/drafting.ts';
import { buildFillFields, quickFill } from '../application/quick-fill.ts';
import { sessionCoverLetter, sessionTailoredMaterials } from '../application/tailored.ts';
import { NEXT, type AuthedContext } from './context.ts';
import { logger } from '../http/log.ts';

export async function instantApplyRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  if (url.pathname === '/api/v1/instant-apply/intakes' && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
    if (!await rateLimit(response, `instant-apply:${tenantId}:${userId}`, 10, 60_000)) return;
    const idempotencyKey = request.headers['idempotency-key'];
    if (typeof idempotencyKey !== 'string') return send(response, 400, { error: { code: 'VALIDATION', message: 'Provide an Idempotency-Key header.' } });
    const body = await readJson(request);
    const sourceUrl = cleanText(body.sourceUrl, 'sourceUrl', 2_048);
    const consent = body.consent;
    if (!consent || typeof consent !== 'object' || (consent as Record<string, unknown>).processJobPage !== true || (consent as Record<string, unknown>).policyVersion !== '1') {
      return send(response, 400, { error: { code: 'CONSENT_REQUIRED', message: 'Confirm that JobPilot may retrieve and extract this public job page.' } });
    }
    const intake = await instantApply.createIntake(userId, tenantId, sourceUrl, idempotencyKey, '1', body.snapshot);
    if (intake.created && enableInlineTestWorker) setImmediate(() => { void instantApply.processPending().catch(() => logger.error('Instant Apply worker failed to claim work.')); });
    // A link the user pasted (launcher, extension) can bring its whole company board in for everyone. Best effort.
    if (intake.created) await sourceSuggestions.suggestQuietly(sourceUrl);
    return send(response, 202, { data: { sessionId: intake.session.id, status: intake.session.status, created: intake.created } });
  }

  const instantSessionMatch = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})$/i);
  if (instantSessionMatch && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
    const session = await instantApply.getSession(instantSessionMatch[1], userId, tenantId);
    if (!session) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Intake session not found.' } });
    return send(response, 200, { data: session });
  }

  const instantSessionAction = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/(cancel|retry|accept)$/i);
  if (instantSessionAction && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
    if (instantSessionAction[2] === 'retry' && !await rateLimit(response, `instant-apply-retry:${tenantId}:${userId}`, 3, 60_000)) return;
    const session = instantSessionAction[2] === 'cancel'
      ? await instantApply.cancelSession(instantSessionAction[1], userId, tenantId)
      : instantSessionAction[2] === 'accept' ? await instantApply.acceptPage(instantSessionAction[1], userId, tenantId)
      : await instantApply.retrySession(instantSessionAction[1], userId, tenantId);
    if (instantSessionAction[2] === 'retry' && enableInlineTestWorker) setImmediate(() => { void instantApply.processPending().catch(() => logger.error('Instant Apply worker failed to claim work.')); });
    return send(response, 200, { data: session });
  }

  // IA-3a: match and draft an Instant Apply job with the same deterministic services as feed jobs.
  const instantSessionPrep = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/(match|draft-materials|tailored-cv|screening-answers)$/i);
  if (instantSessionPrep && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
    const session = await instantApply.getSession(instantSessionPrep[1], userId, tenantId);
    if (!session) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Intake session not found.' } });
    if (session.status !== 'EXTRACTED' || !session.job) return send(response, 409, { error: { code: 'CONFLICT', message: 'Matching and drafting are available after extraction completes.' } });
    const job = {
      id: session.id, title: session.job.title ?? 'this role', company: session.job.company ?? 'the employer',
      location: session.job.location, description: session.job.description,
      workMode: /\bremote\b/i.test(session.job.location ?? '') ? 'REMOTE' as const : 'UNKNOWN' as const,
    };
    const profileSnapshot = await candidateProfiles.getSessionProfile(userId, tenantId, session.id);
    if (!profileSnapshot) return send(response, 409, { error: { code: 'PROFILE_REQUIRED', message: 'Select a candidate profile for this job before matching or drafting.' } });
    const facts = await candidateProfiles.getSessionFacts(userId, tenantId, session.id);
    if (instantSessionPrep[2] === 'match') return send(response, 200, { data: { ...scoreJob(job, facts, readMatchPreferences(await readJson(request))), jobId: null, instantApplySessionId: session.id, candidateProfileId: profileSnapshot.profileId, candidateProfileVersion: profileSnapshot.version } });
    if (!await rateLimit(response, `instant-apply-draft:${tenantId}:${userId}`, 10, 60_000)) return;
    if (!await withinPlan(response, userId, tenantId, 'draft')) return;
    // A draft requires a global opt-in and a live per-job allowlist/budget.
    const materialType = instantSessionPrep[2] === 'tailored-cv' ? 'TAILORED_CV' : instantSessionPrep[2] === 'screening-answers' ? 'SCREENING_ANSWERS' : 'COVER_LETTER';
    const generationConsent = await candidateProfiles.assertCanGenerate(userId, tenantId, session.id, materialType);
    const assessments = await assessSessionRequirements(session, facts, userId, tenantId);
    const link = { instantApplySessionId: session.id };
    const provenance = { profileId: profileSnapshot.profileId, profileVersion: profileSnapshot.version, generationConsentId: generationConsent.id,
      sourceFactIds: assessments.filter((item) => item.status === 'HAVE' && item.factId).map((item) => item.factId!) ,
      sourceCvDocumentId: null }; // CV bytes are not parsed by this feature; do not claim they were used.
    if (instantSessionPrep[2] === 'tailored-cv') {
      const cv = await draftWithModelOrTemplate('TAILORED_CV', job, assessments, facts, () => draftTailoredCv(job, assessments, facts), userId);
      return send(response, 201, { data: await saveMaterial(userId, tenantId, link, 'TAILORED_CV', cv.content, cv, provenance) });
    }
    if (instantSessionPrep[2] === 'screening-answers') {
      const body = await readJson(request);
      const questions = Array.isArray(body.questions) ? body.questions.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean) : [];
      if (!questions.length || questions.length > 15 || questions.some((question) => question.length > 500)) {
        return send(response, 400, { error: { code: 'VALIDATION', message: 'Provide 1 to 15 questions, each up to 500 characters.' } });
      }
      const screening = await draftScreeningWithModelOrTemplate(userId, tenantId, job, questions, assessments, facts);
      return send(response, 201, { data: await saveMaterial(userId, tenantId, link, 'SCREENING_ANSWERS', screening.content, screening, provenance) });
    }
    const linked = new Set(assessments.filter((item) => item.status === 'HAVE' && item.factId).map((item) => item.factId));
    const letter = await draftWithModelOrTemplate('COVER_LETTER', job, assessments, facts, () => {
      const draft = draftApplicationMaterials(job, facts.filter((fact) => linked.has(fact.id)));
      return { ...draft, content: draft.coverLetter };
    }, userId);
    return send(response, 201, { data: await saveMaterial(userId, tenantId, link, 'COVER_LETTER', letter.content, letter, provenance) });
  }

  const requirementRoute = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/requirements(?:\/(\d{1,2}))?$/i);
  if (requirementRoute && ((method === 'GET' && !requirementRoute[2]) || (method === 'PUT' && requirementRoute[2]))) {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
    const session = await instantApply.getSession(requirementRoute[1], userId, tenantId);
    if (!session) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Intake session not found.' } });
    if (session.status !== 'EXTRACTED' || !session.job) return send(response, 409, { error: { code: 'CONFLICT', message: 'Requirements are available after extraction completes.' } });
    const facts = await candidateProfiles.getSessionFacts(userId, tenantId, session.id);
    if (method === 'GET') return send(response, 200, { data: await assessSessionRequirements(session, facts, userId, tenantId) });
    const index = Number(requirementRoute[2]);
    const requirements = session.job.requirements ?? [];
    if (index >= requirements.length) return send(response, 400, { error: { code: 'VALIDATION', message: 'Unknown requirement.' } });
    const body = await readJson(request);
    if (body.status === null) {
      await persistence.deleteRequirementAnswer(session.id, index, userId, tenantId);
    } else if (body.status === 'HAVE' || body.status === 'GAP') {
      const factId = body.status === 'HAVE' && typeof body.factId === 'string' ? body.factId : null;
      if (body.status === 'HAVE' && (!factId || !facts.some((fact) => fact.id === factId))) {
        return send(response, 400, { error: { code: 'VALIDATION', message: 'Choose one of your profile facts as evidence.' } });
      }
      await persistence.upsertRequirementAnswer({ sessionId: session.id, index, userId, tenantId, text: requirements[index], status: body.status, factId, now: new Date().toISOString() });
    } else {
      return send(response, 400, { error: { code: 'VALIDATION', message: 'status must be HAVE, GAP or null.' } });
    }
    return send(response, 200, { data: (await assessSessionRequirements(session, facts, userId, tenantId))[index] });
  }

  return NEXT;
}

export async function instantApplyHandoffRoutes(ctx: AuthedContext): Promise<unknown> {
  const { request, response, url, method, userId, tenantId } = ctx;
  // IA-3d: the guided employer handoff for a session. Every material brought along must already be APPROVED by the user.
  // What JobPilot sends with this application: the CV and cover letter tailored to the job (no button; made the same
  // way as in the server fill). Downloadable so the user can always see exactly what went out.
  const applicationFile = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/application-files\/(cv\.pdf|cover-letter\.txt)$/i);
  if (applicationFile && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
    const pdf = applicationFile[2].toLowerCase() === 'cv.pdf';
    const tailored = await sessionTailoredMaterials(userId, tenantId, applicationFile[1]);
    const body = pdf ? tailored?.cv.bytes : Buffer.from(await sessionCoverLetter(userId, tenantId, applicationFile[1]) ?? '', 'utf8');
    if (!body?.length) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'No tailored CV or cover letter for this job: add your resume or upload a CV, and make sure the job was read.' } });
    const cvName = tailored?.cv.fileName ?? 'CV.pdf';
    const name = pdf ? cvName : cvName.replace(/ ?CV\.pdf$/, '').concat(' cover letter.txt').trim();
    response.writeHead(200, {
      'content-type': pdf ? 'application/pdf' : 'text/plain; charset=utf-8', 'content-length': String(body.length),
      'content-disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
    });
    return response.end(body);
  }

  const sessionFill = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/fill-data$/i);
  if (sessionFill && method === 'GET') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
    const session = await instantApply.getSession(sessionFill[1], userId, tenantId);
    if (!session) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Intake session not found.' } });
    const profile = await candidateProfiles.getSessionProfile(userId, tenantId, session.id);
    if (!profile) return send(response, 409, { error: { code: 'PROFILE_REQUIRED', message: 'Select a candidate profile for this job before filling a form.' } });
    const fields = await buildFillFields(userId, tenantId, session.id, profile);
    return send(response, 200, { data: { instantApplySessionId: session.id, fields, automatedSubmission: false } });
  }

  // One-click apply from the extension: picks your only profile if none is selected, returns what to fill and, when
  // you allowed it, drafts for the open questions left on the form (application/quick-fill.ts).
  const quickFillRoute = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/quick-fill$/i);
  if (quickFillRoute && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
    const result = await quickFill(userId, tenantId, quickFillRoute[1], await readJson(request));
    if ('error' in result) return send(response, result.status, { error: result.error });
    return send(response, 200, { data: result });
  }

  const sessionHandoff = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/prepare$/i);
  if (sessionHandoff && method === 'POST') {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
    const session = await instantApply.getSession(sessionHandoff[1], userId, tenantId);
    if (!session) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Intake session not found.' } });
    if (session.status !== 'EXTRACTED' || !session.job) return send(response, 409, { error: { code: 'CONFLICT', message: 'The employer handoff is available after extraction completes.' } });
    const body = await readJson(request);
    if (body.consent !== true) return send(response, 400, { error: { code: 'CONSENT_REQUIRED', message: 'Confirm that you will review and submit the application yourself on the employer site.' } });
    const materialIds = Array.isArray(body.materialIds) ? [...new Set(body.materialIds.filter((item): item is string => typeof item === 'string'))] : [];
    if (!materialIds.length || materialIds.length > 10) return send(response, 400, { error: { code: 'VALIDATION', message: 'Choose 1 to 10 approved drafts to take to the employer site.' } });
    const materials = await persistence.listHandoffMaterials(session.id, userId, tenantId, materialIds);
    if (materials.length !== materialIds.length) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'One or more drafts were not found for this job.' } });
    const selectedProfile = await candidateProfiles.getSessionProfile(userId,tenantId,session.id);
    if (!selectedProfile) return send(response, 409, { error: { code: 'PROFILE_REQUIRED', message: 'Select a candidate profile before using generated materials.' } });
    const staleProfileMaterials = materials.filter((material) => material.profileId !== selectedProfile.profileId || material.profileVersion !== selectedProfile.version).map((material) => material.id);
    if (staleProfileMaterials.length) return send(response, 409, { error: { code: 'PROFILE_VERSION_MISMATCH', message: 'These drafts were generated from an older profile version. Regenerate them using the currently selected profile before handoff.', details: { materialIds: staleProfileMaterials } } });
    const unapproved = materials.filter((material) => material.reviewStatus !== 'APPROVED').map((material) => material.id);
    if (unapproved.length) return send(response, 409, { error: { code: 'MATERIALS_NOT_APPROVED', message: 'Approve every draft you take to the employer site first.', details: { materialIds: unapproved } } });
    const application = await service.create({ userId, jobTitle: session.job.title ?? 'Untitled role', companyName: session.job.company ?? 'Unknown employer' }, `instant-apply:${session.id}`, tenantId);
    await persistence.insertApplicationEvent({ applicationId: application.id, userId, tenantId, eventType: 'APPLICATION_PREPARED', metadata: { instantApplySessionId: session.id, materialIds, adapter: 'manual-web', consent: true, consentScope: 'OPEN_EMPLOYER_SITE_WITH_APPROVED_MATERIALS' }, now: new Date().toISOString() });
    return send(response, 200, { data: { applicationId: application.id, instantApplySessionId: session.id, status: application.status, adapter: 'manual-web',
      applyUrl: session.job.finalUrl || session.sourceUrl, materialIds, consentRecorded: true, nextAction: 'USER_OPENS_EMPLOYER_SITE', automatedSubmission: false,
      notice: 'Open the employer site yourself, paste your approved drafts, and submit only after checking every field.' } });
  }

  return NEXT;
}

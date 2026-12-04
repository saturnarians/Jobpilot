import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ApplicationError, ApplicationService } from '../../../packages/applications/src/application-service.ts';
import { AuthService, IdentityError, type IssuedAccountToken } from '../../../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../../../packages/persistence/src/sqlite-store.ts';
import { ApiPersistence, GenerationPolicyError } from '../../../packages/persistence/src/api-persistence.ts';
import { CvStorageError, CvStorageService } from '../../../packages/storage/src/cv-storage.ts';
import { isApplicationStatus } from '../../../packages/contracts/src/application.ts';
import { assessRequirements, draftApplicationMaterials, draftScreeningAnswers, draftTailoredCv, linkedEvidence, scoreJob, SENSITIVE_QUESTION, type RequirementAnswer } from '../../../packages/matching/src/matching.ts';
import { generateGroundedMaterial, generateScreeningAnswers, generatorFromEnv, GenerationUnavailableError, type GenerationPurpose } from '../../../packages/generation/src/text-generation.ts';
import { OutcomeError, OutcomeService } from '../../../packages/outcomes/src/outcome-service.ts';
import { isApplicationOutcomeType } from '../../../packages/contracts/src/outcomes.ts';
import { createHash, timingSafeEqual } from 'node:crypto';
import { ExecutionSettingsError, ExecutionSettingsService } from '../../../packages/execution/src/execution-settings.ts';
import { CandidateProfileError, CandidateProfileService } from '../../../packages/candidate-profiles/src/candidate-profile-service.ts';
import { InstantApplyError, InstantApplyService } from '../../../packages/instant-apply/src/instant-apply-service.ts';
import { ExtensionAuthError, ExtensionAuthService, EXTENSION_SCOPES } from '../../../packages/identity/src/extension-auth-service.ts';
import { exportContentTypes, exportFormats, toDocx, toPdf, type ExportFormat } from '../../../packages/documents/src/document-export.ts';
import { renderAccountPage, renderExtensionAuthorizePage, renderLauncherPage, renderLoginPage, renderResumePage, renderSessionPage } from './instant-apply-pages.ts';
import { PrefillError, PrefillRehearsalService } from '../../../packages/browser-prefill/src/prefill-service.ts';
import { AnswerError, ApplicationAnswersService } from '../../../packages/browser-prefill/src/answers-service.ts';
import { autopilotFlagsFromEnv } from '../../../packages/browser-prefill/src/autopilot.ts';
import { SecretBox } from '../../../packages/security/src/secret-box.ts';
import { ResumeConflictError, ResumeService } from '../../../packages/resume/src/resume-service.ts';
import { BillingError, BillingService, billingConfigFromEnv } from '../../../packages/billing/src/billing-service.ts';
import { verifyPaystackWebhook } from '../../../packages/billing/src/paystack.ts';
import { AccountDataService } from '../../../packages/account/src/account-data-service.ts';
import { ResumeValidationError, resumeEvidence, resumeFillFields } from '../../../packages/resume/src/resume.ts';
import { normalizeQuestion } from '../../../packages/browser-prefill/src/autopilot.ts';
import { enabledPrefillAdapters, type BrowserSession } from '../../../packages/browser-prefill/src/prefill-rehearsal.ts';
import { openStagehandSession, stagehandOptionsFromEnv } from '../../../packages/browser-prefill/src/stagehand-session.ts';

const store = new SqliteStore();
const persistence = new ApiPersistence(store);
const service = new ApplicationService(store);
const auth = new AuthService(store);
const extensionAuth = new ExtensionAuthService(store);
const cvStorage = new CvStorageService(store);
const outcomeService = new OutcomeService(store);
const executionSettings = new ExecutionSettingsService(store);
const candidateProfiles = new CandidateProfileService(store);
// Optional AI drafting; null unless explicitly configured (see docs/llm-strategy.md). Templates are the fallback.
const textGeneration = generatorFromEnv();

// The fixture adapter is available only to explicit NODE_ENV=test integration runs.
// It is pinned to example.com and never changes production URL validation or fetching.
const useInstantApplyTestFixture = process.env.NODE_ENV === 'test'
  && process.env.JOBPILOT_TEST_INSTANT_APPLY_FIXTURE === '1';
let failOnceAttempts = 0;
const instantApply = new InstantApplyService(store, useInstantApplyTestFixture ? {
  validateUrl: async (value) => {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'example.com' || url.port || url.username || url.password) {
      throw new Error('Test fixture accepts only HTTPS URLs on example.com.');
    }
    return url;
  },
  extract: async (sourceUrl) => {
    const url = new URL(sourceUrl);
    if (url.pathname.endsWith('/always-fail')) throw new Error('TEST_FIXTURE_EXTRACTION_FAILURE');
    if (url.pathname.endsWith('/fail-once') && failOnceAttempts++ === 0) throw new Error('TEST_FIXTURE_TRANSIENT_FAILURE');
    if (url.pathname.endsWith('/slow')) await new Promise((resolve) => setTimeout(resolve, 1_000));
    return {
      method: 'JSON_LD',
      contentHash: createHash('sha256').update(sourceUrl).digest('hex'),
      job: {
        title: 'Fixture Platform Engineer',
        company: 'Fixture Systems Ltd',
        location: 'Remote',
        description: 'Build reliable systems from a deterministic integration fixture.',
        employmentType: 'FULL_TIME',
        datePosted: null,
        requirements: ['TypeScript services in production', 'Experience with on-call rotations'],
        sourceUrl,
        finalUrl: sourceUrl,
      },
    };
  },
} : {});
// Prefill rehearsal (docs/features/prefill-rehearsal.md). Off unless JOBPILOT_PREFILL_ADAPTERS lists an adapter.
// NODE_ENV=test can swap Chrome for an in-memory form so integration tests never launch a browser.
const usePrefillTestFixture = process.env.NODE_ENV === 'test' && process.env.JOBPILOT_TEST_PREFILL_FIXTURE === '1';
// Encryption at rest for sensitive answers; null (and sensitive defaults off) without a key. No external logins are stored.
const secretBox = SecretBox.fromEnv();
const applicationAnswers = new ApplicationAnswersService(store, secretBox);
// Structured resume (JSON Resume). The backend's record of the person; external logins stay in their browser.
const resumes = new ResumeService(store);
// Billing (Paystack). Off unless PAYSTACK_SECRET_KEY, PAYSTACK_PRO_PLAN_CODE and PAYSTACK_PRO_AMOUNT_KOBO are set.
const billing = new BillingService(store, billingConfigFromEnv());
const accountData = new AccountDataService(store, {
  answers: (userId, tenantId) => applicationAnswers.list(userId, tenantId),
  readCv: (key) => cvStorage.readByStorageKey(key),
  removeCv: (key) => cvStorage.removeByStorageKey(key),
  cancelBilling: (userId, tenantId) => billing.cancelForDeletion(userId, tenantId),
});
/** Confirmed facts first; resume fields fill keys the facts don't cover (the resume is the user's own statement). */
async function fillFacts(userId: string, tenantId: string, facts: Array<{ key: string; value: string; verified: boolean }>) {
  const resume = (await resumes.get(userId, tenantId))?.resume;
  const known = new Set(facts.map((fact) => fact.key.trim().toLowerCase()));
  return [...facts, ...(resume ? resumeFillFields(resume).filter((field) => !known.has(field.key)).map((field) => ({ ...field, verified: true })) : [])];
}
const prefill = new PrefillRehearsalService(store, {
  enabledAdapters: () => enabledPrefillAdapters(),
  // Autopilot (saved answers, sensitive defaults, submit): every flag is off unless set; see docs/features/autopilot.md.
  autopilot: () => autopilotFlagsFromEnv(),
  // Each user opts in to automatic submission by choosing the Autonomous execution mode.
  userAllowsSubmit: async (userId, tenantId) => (await executionSettings.getPreference(userId, tenantId)).mode === 'AUTONOMOUS',
  // Dev only: in a visible browser, wait for the developer to solve a verification check themselves.
  humanChallengeWaitMs: process.env.NODE_ENV !== 'production' && process.env.JOBPILOT_PREFILL_HEADFUL === 'true'
    ? Math.max(0, Math.min(600_000, Number(process.env.JOBPILOT_PREFILL_HUMAN_WAIT_MS ?? 180_000) || 0)) : 0,
  openSession: usePrefillTestFixture ? async () => fixturePrefillSession() : () => openStagehandSession(stagehandOptionsFromEnv()),
  aiLookupLimit: Math.max(0, Math.min(10, Number(process.env.JOBPILOT_PREFILL_AI_LOOKUPS ?? 0) || 0)),
  // Same inputs as the extension's fill-data: confirmed facts and drafts approved for the pinned profile version.
  loadInputs: async ({ sessionId, userId, tenantId }) => {
    const profile = await candidateProfiles.getSessionProfile(userId, tenantId, sessionId);
    if (!profile) throw new Error('PROFILE_REQUIRED');
    const facts = await fillFacts(userId, tenantId, (await candidateProfiles.getSessionFacts(userId, tenantId, sessionId)).map((fact) => ({ key: fact.key, value: fact.value, verified: Boolean(fact.verified) })));
    const coverLetter = (await persistence.listApprovedSessionMaterials(sessionId, userId, tenantId))
      .find((material) => material.type === 'COVER_LETTER' && material.profileId === profile.profileId && material.profileVersion === profile.version)?.content;
    // The profile's own CV file is uploaded, never generated highlights; it must have passed the malware scan.
    const cv = profile.cvDocuments[0] ? await cvStorage.copyForUpload(userId, tenantId, profile.cvDocuments[0].id) : null;
    const answers = await applicationAnswers.forPlanning(userId, tenantId);
    return { facts, materials: { coverLetter, resumePath: cv?.path }, answers, cleanup: cv?.cleanup };
  },
});
function fixturePrefillSession(): BrowserSession {
  const fields = [
    { ref: '0', label: 'Full name', kind: 'text' as const, required: true, currentValue: '' },
    { ref: '1', label: 'Email', kind: 'email' as const, required: true, currentValue: '' },
    { ref: '2', label: 'Do you require visa sponsorship?', kind: 'text' as const, required: true, currentValue: '' },
  ];
  const values = new Map<string, string>();
  return {
    open: async (url) => ({ finalUrl: url }), detectChallenge: async () => 'NONE', listFields: async () => fields,
    fill: async (ref, value) => { values.set(ref, value); }, selectOption: async (ref, value) => { values.set(ref, value); },
    upload: async (ref, path) => { values.set(ref, path); }, readValue: async (ref) => values.get(ref) ?? '',
    screenshot: async () => new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')),
    close: async () => undefined,
  };
}
const runPrefillWorker = () => { void prefill.processPending().catch(() => console.error('Prefill worker failed to claim work.')); };
const port = Number(process.env.PORT ?? 3000);
const isProduction = process.env.NODE_ENV === 'production';
const disableTestInstantApplyWorker = process.env.NODE_ENV === 'test'
  && process.env.JOBPILOT_DISABLE_INSTANT_APPLY_WORKER === '1';
// Containers need a non-loopback bind; local development remains loopback-only.
const host = process.env.HOST ?? (isProduction ? '0.0.0.0' : '127.0.0.1');
const COOKIE_NAME = 'jobpilot_session';
const MAX_JSON_BYTES = 32_000;
const MAX_CV_BYTES = 5 * 1024 * 1024;

if (isProduction) {
  if (!process.env.APP_ORIGIN) throw new Error('APP_ORIGIN is required in production for CSRF validation.');
  if (!process.env.EMAIL_DELIVERY_URL || !process.env.EMAIL_DELIVERY_TOKEN) throw new Error('EMAIL_DELIVERY_URL and EMAIL_DELIVERY_TOKEN are required in production.');
  if (!process.env.CV_STORAGE_DIR || !isAbsolute(process.env.CV_STORAGE_DIR)) throw new Error('Set CV_STORAGE_DIR to an absolute private storage path in production.');
}

const server = createServer(async (request, response) => {
  setJsonHeaders(response);
  const requestId = randomUUID();
  response.setHeader('x-request-id', requestId);
  const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
  // Chrome attaches the user's site cookie to extension requests; a bearer token must be the sole credential.
  const sessionToken = readBearerToken(request.headers.authorization) ? undefined : readCookie(request.headers.cookie, COOKIE_NAME);
  const method = request.method ?? 'GET';
  const ip = request.socket.remoteAddress ?? 'unknown';
  const configuredExtensionId = process.env.JOBPILOT_EXTENSION_ID ?? '';
  const allowedExtensionOrigin = configuredExtensionId ? `chrome-extension://${configuredExtensionId}` : '';
  const requestOrigin = request.headers.origin;

  // CORS is restricted to the single configured extension ID; it is not an authorization mechanism.
  if (requestOrigin && requestOrigin === allowedExtensionOrigin) {
    response.setHeader('access-control-allow-origin', allowedExtensionOrigin);
    response.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    response.setHeader('access-control-allow-headers', 'Authorization, Content-Type, Idempotency-Key');
    response.setHeader('access-control-max-age', '600');
    response.setHeader('vary', 'Origin');
  }
  if (method === 'OPTIONS') {
    if (requestOrigin !== allowedExtensionOrigin || !allowedExtensionOrigin) {
      return send(response, 403, { error: { code: 'CORS_REJECTED', message: 'Request origin is not allowed.' } });
    }
    response.statusCode = 204;
    return response.end();
  }

  // The launcher pages contain no private data; all session data is loaded through authenticated APIs.
  if (method === 'GET' && url.pathname === '/login') {
    const requestedReturnTo = url.searchParams.get('returnTo') ?? '/launch';
    const page = renderLoginPage(requestedReturnTo);
    return sendHtml(response, page.html, page.nonce);
  }
  if (method === 'GET' && (url.pathname === '/resume' || url.pathname === '/account')) {
    const page = url.pathname === '/resume' ? renderResumePage() : renderAccountPage();
    return sendHtml(response, page.html, page.nonce);
  }
  if (method === 'GET' && url.pathname === '/extension/authorize') {
    const extensionId = url.searchParams.get('client_id') ?? '';
    const redirectUri = url.searchParams.get('redirect_uri') ?? '';
    const state = url.searchParams.get('state') ?? '';
    const codeChallenge = url.searchParams.get('code_challenge') ?? '';
    const nonce = url.searchParams.get('nonce') ?? '';
    const scopes = (url.searchParams.get('scope') ?? '').split(/\s+/).filter(Boolean);
    const valid = extensionId === configuredExtensionId && /^[a-p]{32}$/.test(extensionId)
      && redirectUri === `https://${extensionId}.chromiumapp.org/`
      && /^[A-Za-z0-9_-]{16,128}$/.test(state)
      && /^[A-Za-z0-9_-]{43}$/.test(codeChallenge)
      && /^[A-Za-z0-9_-]{16,128}$/.test(nonce)
      && scopes.length > 0 && scopes.length <= EXTENSION_SCOPES.length
      && scopes.every((scope) => EXTENSION_SCOPES.includes(scope as typeof EXTENSION_SCOPES[number]))
      && new Set(scopes).size === scopes.length;
    if (!valid) return send(response, 400, { error: { code: 'VALIDATION', message: 'Extension authorization request is invalid.' } });
    if (!await auth.resolveSession(sessionToken)) {
      response.statusCode = 302;
      response.setHeader('location', `/login?returnTo=${encodeURIComponent(url.pathname + url.search)}`);
      return response.end();
    }
    const page = renderExtensionAuthorizePage({ extensionId, redirectUri, state, codeChallenge, nonce, scopes });
    return sendHtml(response, page.html, page.nonce);
  }
  if (method === 'GET' && (url.pathname === '/launch' || url.pathname === '/prepare')) {
    const page = renderLauncherPage(url.searchParams.get('url') ?? '', url.pathname === '/prepare' ? 'instant' : 'analysis');
    return sendHtml(response, page.html, page.nonce);
  }
  const reviewPageMatch = url.pathname.match(/^\/instant-apply\/sessions\/([0-9a-f-]{36})$/i);
  if (method === 'GET' && reviewPageMatch) {
    const page = renderSessionPage(reviewPageMatch[1], url.searchParams.get('mode') === 'instant' ? 'instant' : 'analysis');
    return sendHtml(response, page.html, page.nonce);
  }

  try {
  if (method === 'POST' && url.pathname === '/api/v1/extension/auth/exchange') {
    if (requestOrigin !== allowedExtensionOrigin || !allowedExtensionOrigin) {
      return send(response, 403, { error: { code: 'CORS_REJECTED', message: 'Request origin is not allowed.' } });
    }
    if (!await rateLimit(response, `extension-exchange:${ip}`, 10, 60_000)) return;
    const body = await readJson(request);
    const issued = await extensionAuth.exchange({
      code: body.code, codeVerifier: body.codeVerifier, extensionId: body.extensionId,
      redirectUri: body.redirectUri, nonce: body.nonce,
    });
    return send(response, 200, { data: issued });
  }

  if (method === 'POST' && url.pathname === '/api/v1/extension/auth/revoke') {
    const token = readBearerToken(request.headers.authorization);
    const principal = await extensionAuth.resolveAccessToken(token);
    if (!token || !principal) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Extension session is invalid.' } });
    if (requestOrigin !== `chrome-extension://${principal.extensionId}`) {
      return send(response, 403, { error: { code: 'CORS_REJECTED', message: 'Request origin is not allowed.' } });
    }
    await extensionAuth.revokeAccessToken(token);
    return send(response, 200, { data: { revoked: true } });
  }

  if (sessionToken && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !isValidOrigin(request.headers.origin, request.headers.host)) {
    return send(response, 403, { error: { code: 'CSRF_REJECTED', message: 'Request origin is not allowed.' } });
  }

  // Paystack webhook: no session; authenticity comes from the signature over the raw body.
  if (method === 'POST' && url.pathname === '/api/v1/billing/paystack/webhook') {
    if (!billing.enabled) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Not found.' } });
    const raw = await readRaw(request, 256_000);
    if (!verifyPaystackWebhook(raw, request.headers, { secretKey: process.env.PAYSTACK_SECRET_KEY, signingSecret: process.env.PAYSTACK_WEBHOOK_SIGNING_SECRET })) {
      return send(response, 401, { error: { code: 'INVALID_SIGNATURE', message: 'Invalid webhook signature.' } });
    }
    try { await billing.handleWebhook(raw); } catch { return send(response, 500, { error: { code: 'WEBHOOK_FAILED', message: 'Could not process the event.' } }); }
    return send(response, 200, { received: true });
  }

  if (method === 'GET' && url.pathname === '/health') {
    return send(response, 200, { status: 'ok', service: 'jobpilot-api' });
  }

  if (method === 'GET' && url.pathname === '/ready') {
    try {
      await persistence.checkReady();
      return send(response, 200, { status: 'ready', service: 'jobpilot-api' });
    } catch {
      return send(response, 503, { status: 'not_ready', service: 'jobpilot-api' });
    }
  }

    if (method === 'POST' && url.pathname === '/api/v1/auth/register') {
      if (!await rateLimit(response, `register:${ip}`, 5, 60 * 60_000)) return;
      const body = await readJson(request);
      const created = await auth.register(body.email, body.password);
      await deliverAccountToken('EMAIL_VERIFY', created.verification);
      return send(response, 201, { data: { userId: created.userId, tenantId: created.tenantId, verificationRequired: true,
        ...(!isProduction ? { developmentVerificationToken: created.verification.token } : {}) } });
    }

    if (method === 'POST' && url.pathname === '/api/v1/auth/verify-email') {
      if (!await rateLimit(response, `verify:${ip}`, 20, 60 * 60_000)) return;
      const body = await readJson(request);
      await auth.verifyEmail(body.token);
      return send(response, 200, { data: { verified: true } });
    }

    if (method === 'POST' && url.pathname === '/api/v1/auth/verification/resend') {
      if (!await rateLimit(response, `verify-resend:${ip}`, 3, 15 * 60_000)) return;
      const body = await readJson(request);
      const issued = await auth.requestEmailVerification(body.email);
      if (issued) await deliverAccountToken('EMAIL_VERIFY', issued);
      return send(response, 202, { data: { accepted: true, ...(!isProduction && issued ? { developmentVerificationToken: issued.token } : {}) } });
    }

    if (method === 'POST' && url.pathname === '/api/v1/auth/login') {
      if (!await rateLimit(response, `login:${ip}`, 10, 15 * 60_000)) return;
      const body = await readJson(request);
      const login = await auth.login(body.email, body.password);
      setSessionCookie(response, login.token, login.expiresAt);
      return send(response, 200, { data: { userId: login.userId, tenantId: login.tenantId, expiresAt: login.expiresAt } });
    }

    if (method === 'POST' && url.pathname === '/api/v1/auth/password-reset/request') {
      if (!await rateLimit(response, `password-reset:${ip}`, 5, 15 * 60_000)) return;
      const body = await readJson(request);
      const issued = await auth.requestPasswordReset(body.email);
      if (issued) await deliverAccountToken('PASSWORD_RESET', issued);
      // Always the same public response, regardless of whether the email exists.
      return send(response, 202, { data: { accepted: true,
        ...(!isProduction && issued ? { developmentResetToken: issued.token } : {}) } });
    }

    if (method === 'POST' && url.pathname === '/api/v1/auth/password-reset/confirm') {
      if (!await rateLimit(response, `password-reset-confirm:${ip}`, 10, 15 * 60_000)) return;
      const body = await readJson(request);
      await auth.resetPassword(body.token, body.password);
      return send(response, 200, { data: { passwordReset: true, sessionsRevoked: true } });
    }

    if (method === 'POST' && url.pathname === '/api/v1/auth/logout') {
      const currentSession = await auth.resolveSession(sessionToken);
      if (currentSession) await extensionAuth.revokeUserCredentials(currentSession.userId, currentSession.tenantId);
      await auth.logout(sessionToken);
      clearSessionCookie(response);
      return send(response, 200, { data: { loggedOut: true } });
    }

    if (method === 'POST' && url.pathname === '/api/v1/auth/renew') {
      if (!await rateLimit(response, `session-renew:${ip}`, 30, 15 * 60_000)) return;
      if (!sessionToken) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
      const renewed = await auth.renewSession(sessionToken);
      if (!renewed) { clearSessionCookie(response); return send(response, 401, { error: { code: 'SESSION_INVALID', message: 'Sign in to continue.' } }); }
      setSessionCookie(response, renewed.token, renewed.expiresAt);
      return send(response, 200, { data: { userId: renewed.userId, tenantId: renewed.tenantId, expiresAt: renewed.expiresAt } });
    }

    const session = await auth.resolveSession(sessionToken);
    if (method === 'POST' && url.pathname === '/api/v1/extension/authorization-codes') {
      if (!session) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to authorize the browser extension.' } });
      if (!await rateLimit(response, `extension-authorize:${session.tenantId}:${session.userId}`, 5, 60_000)) return;
      const body = await readJson(request);
      const issued = await extensionAuth.issueAuthorizationCode(session.userId, session.tenantId, {
        extensionId: body.extensionId, redirectUri: body.redirectUri, nonce: body.nonce,
        codeChallenge: body.codeChallenge, scopes: body.scopes,
      });
      return send(response, 201, { data: issued });
    }
    if (method === 'GET' && url.pathname === '/api/v1/auth/me') {
      if (!session) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
      return send(response, 200, { data: { userId: session.userId, tenantId: session.tenantId, expiresAt: session.expiresAt } });
    }

    // Development-only identity shim; never available in production.
    const extensionToken = readBearerToken(request.headers.authorization);
    const extensionPrincipal = await extensionAuth.resolveAccessToken(extensionToken);
    const devUserId = !isProduction && process.env.ENABLE_DEV_AUTH !== 'false' ? request.headers['x-dev-user-id'] : undefined;
    const userId = session?.userId ?? extensionPrincipal?.userId
      ?? (typeof devUserId === 'string' && devUserId.trim() ? devUserId.trim() : undefined);
    const tenantId = session?.tenantId ?? extensionPrincipal?.tenantId;
    if (!userId) return send(response, 401, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
    const usingExtensionToken = !session && !!extensionPrincipal;
    if (usingExtensionToken) {
      // Chrome omits Origin on GETs from an extension with host permission; a web page's cross-origin GET still sends one.
      const originAllowed = requestOrigin === `chrome-extension://${extensionPrincipal.extensionId}`
        || (method === 'GET' && requestOrigin === undefined);
      if (!originAllowed) {
        return send(response, 403, { error: { code: 'CORS_REJECTED', message: 'Request origin is not allowed.' } });
      }
      const canCreateIntake = method === 'POST' && url.pathname === '/api/v1/instant-apply/intakes'
        && extensionPrincipal.scopes.includes('instant_apply:intake:create');
      const canReadSession = method === 'GET' && /^\/api\/v1\/instant-apply\/sessions\/[0-9a-f-]{36}$/i.test(url.pathname)
        && extensionPrincipal.scopes.includes('instant_apply:sessions:read');
      const canReadFill = method === 'GET' && /^\/api\/v1\/instant-apply\/sessions\/[0-9a-f-]{36}\/fill-data$/i.test(url.pathname)
        && extensionPrincipal.scopes.includes('instant_apply:fill:read');
      if (!canCreateIntake && !canReadSession && !canReadFill) {
        return send(response, 403, { error: { code: 'SCOPE_INVALID', message: 'The extension token does not grant this operation.' } });
      }
      if ((canReadSession || canReadFill) && !await rateLimit(response, `extension-session-read:${tenantId}:${userId}`, 60, 60_000)) return;
    }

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
      if (intake.created && !disableTestInstantApplyWorker) setImmediate(() => { void instantApply.processPending().catch(() => console.error('Instant Apply worker failed to claim work.')); });
      return send(response, 202, { data: { sessionId: intake.session.id, status: intake.session.status, created: intake.created } });
    }

    const instantSessionMatch = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})$/i);
    if (instantSessionMatch && method === 'GET') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
      const session = await instantApply.getSession(instantSessionMatch[1], userId, tenantId);
      if (!session) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Intake session not found.' } });
      return send(response, 200, { data: session });
    }

    const instantSessionAction = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/(cancel|retry)$/i);
    if (instantSessionAction && method === 'POST') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
      if (instantSessionAction[2] === 'retry' && !await rateLimit(response, `instant-apply-retry:${tenantId}:${userId}`, 3, 60_000)) return;
      const session = instantSessionAction[2] === 'cancel'
        ? await instantApply.cancelSession(instantSessionAction[1], userId, tenantId)
        : await instantApply.retrySession(instantSessionAction[1], userId, tenantId);
      if (instantSessionAction[2] === 'retry' && !disableTestInstantApplyWorker) setImmediate(() => { void instantApply.processPending().catch(() => console.error('Instant Apply worker failed to claim work.')); });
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
        const cv = await draftWithModelOrTemplate('TAILORED_CV', job, assessments, facts, () => draftTailoredCv(job, assessments, facts));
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
      });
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

    if (url.pathname.startsWith('/api/v1/execution-preference') || url.pathname.startsWith('/api/v1/execution-consents')) {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Execution settings require an authenticated account.' } });
      if (!await rateLimit(response, `execution-settings:${tenantId}:${userId}`, 60, 60_000)) return;
      if (url.pathname === '/api/v1/execution-preference' && method === 'GET') {
        return send(response, 200, { data: await executionSettings.getPreference(userId, tenantId) });
      }
      if (url.pathname === '/api/v1/execution-preference' && method === 'PATCH') {
        const body = await readJson(request);
        return send(response, 200, { data: await executionSettings.updatePreference(userId, tenantId, body.mode) });
      }
      if (url.pathname === '/api/v1/execution-consents' && method === 'GET') {
        return send(response, 200, { data: await executionSettings.listConsents(userId, tenantId) });
      }
      if (url.pathname === '/api/v1/execution-consents' && method === 'POST') {
        const body = await readJson(request);
        const consent = await executionSettings.grantConsent(userId, tenantId, { scope: body.scope, target: body.target, expiresAt: body.expiresAt, policyVersion: body.policyVersion });
        return send(response, 201, { data: consent });
      }
      const consentRevokePrefix = '/api/v1/execution-consents/';
      const consentRevokeSuffix = '/revoke';
      if (url.pathname.startsWith(consentRevokePrefix) && url.pathname.endsWith(consentRevokeSuffix) && method === 'POST') {
        const consentId = url.pathname.slice(consentRevokePrefix.length, -consentRevokeSuffix.length);
        if (!consentId || consentId.includes('/')) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Consent not found.' } });
        return send(response, 200, { data: await executionSettings.revokeConsent(userId, tenantId, decodeURIComponent(consentId)) });
      }
    }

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

    // Billing: plan, usage and limits; checkout and cancellation go through Paystack.
    if (url.pathname.startsWith('/api/v1/billing')) {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
      try {
        if (method === 'GET' && url.pathname === '/api/v1/billing') return send(response, 200, { data: await billing.summary(userId, tenantId) });
        if (method === 'POST' && url.pathname === '/api/v1/billing/checkout') {
          if (!await rateLimit(response, `billing-checkout:${tenantId}:${userId}`, 10, 60 * 60_000)) return;
          const email = await auth.emailFor(userId, tenantId);
          if (!email) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Account not found.' } });
          return send(response, 200, { data: await billing.startCheckout(userId, tenantId, email) });
        }
        if (method === 'POST' && url.pathname === '/api/v1/billing/cancel') { await billing.cancel(userId, tenantId); return send(response, 200, { data: await billing.summary(userId, tenantId) }); }
      } catch (error) {
        if (error instanceof BillingError) return send(response, error.code === 'NOT_CONFIGURED' ? 503 : error.code === 'PROVIDER_ERROR' ? 502 : 409, { error: { code: error.code, message: error.message } });
        throw error;
      }
    }

    // Account data: full export, and permanent deletion after a password check.
    if (url.pathname === '/api/v1/account/export' && method === 'GET') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
      if (!await rateLimit(response, `account-export:${tenantId}:${userId}`, 3, 60 * 60_000)) return;
      const exported = await accountData.export(userId, tenantId);
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': 'attachment; filename="jobpilot-export.json"', 'cache-control': 'private, no-store' });
      return response.end(JSON.stringify(exported, null, 2));
    }
    if (url.pathname === '/api/v1/account/delete' && method === 'POST') {
      if (!tenantId || !session) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to the web app to delete your account.' } });
      if (!await rateLimit(response, `account-delete:${tenantId}:${userId}`, 5, 60 * 60_000)) return;
      const body = await readJson(request);
      if (body.confirm !== 'DELETE MY ACCOUNT') return send(response, 400, { error: { code: 'VALIDATION', message: 'Type DELETE MY ACCOUNT to confirm.' } });
      if (!await auth.confirmPassword(userId, tenantId, body.password)) return send(response, 403, { error: { code: 'AUTH_INVALID', message: 'Password is incorrect.' } });
      await accountData.delete(userId, tenantId);
      clearSessionCookie(response);
      return send(response, 200, { data: { deleted: true } });
    }

    // Structured resume (JSON Resume). PUT requires the version being replaced, so devices cannot overwrite each other.
    if (url.pathname === '/api/v1/resume' || url.pathname === '/api/v1/resume/export') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
      if (method === 'GET' && url.pathname === '/api/v1/resume/export') {
        const stored = await resumes.get(userId, tenantId);
        if (!stored) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'No resume saved yet.' } });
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

    // What autopilot can do for this user on this server (for the session page).
    if (url.pathname === '/api/v1/autopilot' && method === 'GET') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
      const flags = autopilotFlagsFromEnv();
      const mode = (await executionSettings.getPreference(userId, tenantId)).mode;
      return send(response, 200, { data: { submitAvailable: flags.submit && flags.submitAdapters.size > 0, submitAdapters: [...flags.submitAdapters],
        executionMode: mode, submitAllowedForYou: flags.submit && mode === 'AUTONOMOUS', reuseAnswers: flags.reuseAnswers,
        sensitiveDefaults: flags.sensitiveDefaults, encryptionConfigured: secretBox !== null } });
    }

    // Saved application answers (autopilot). Stored only when the user types them; used only when the flags allow.
    const answersRoute = url.pathname.match(/^\/api\/v1\/application-answers(?:\/([0-9a-f-]{36}))?$/i);
    if (answersRoute) {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Saved answers require an authenticated tenant session.' } });
      try {
        if (method === 'GET' && !answersRoute[1]) return send(response, 200, { data: await applicationAnswers.list(userId, tenantId) });
        if (method === 'PUT' && !answersRoute[1]) return send(response, 200, { data: await applicationAnswers.save(userId, tenantId, await readJson(request)) });
        if (method === 'DELETE' && answersRoute[1]) { await applicationAnswers.delete(userId, tenantId, answersRoute[1]); return send(response, 200, { data: { deleted: true } }); }
      } catch (error) {
        if (error instanceof AnswerError) return send(response, error.code === 'NOT_FOUND' ? 404 : 400, { error: { code: error.code, message: error.message } });
        throw error;
      }
    }

    // Prefill rehearsal: fills a server-side copy of a Greenhouse/Lever form for review. Never submits.
    const prefillRoute = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/prefill-rehearsals(?:\/([0-9a-f-]{36})\/screenshot)?$/i);
    if (prefillRoute && ((method === 'POST' && !prefillRoute[2]) || method === 'GET')) {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
      const session = await instantApply.getSession(prefillRoute[1], userId, tenantId);
      if (!session) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Intake session not found.' } });
      if (method === 'GET' && prefillRoute[2]) {
        const image = await prefill.screenshot(userId, tenantId, session.id, prefillRoute[2]);
        if (!image) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Screenshot not found.' } });
        response.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
        return response.end(image);
      }
      if (method === 'GET') return send(response, 200, { data: await prefill.latest(userId, tenantId, session.id) });
      if (session.status !== 'EXTRACTED') return send(response, 409, { error: { code: 'CONFLICT', message: 'Prefill is available after extraction completes.' } });
      if (!await candidateProfiles.getSessionProfile(userId, tenantId, session.id)) return send(response, 409, { error: { code: 'PROFILE_REQUIRED', message: 'Select a candidate profile for this job before filling a form.' } });
      if (!await rateLimit(response, `prefill:${tenantId}:${userId}`, 5, 60 * 60_000)) return;
      if (!await withinPlan(response, userId, tenantId, 'rehearsal')) return;
      const body = await readJson(request);
      try {
        const idempotencyKey = request.headers['idempotency-key'];
        const result = await prefill.request({ userId, tenantId, sessionId: session.id, sourceUrl: session.sourceUrl,
          formUrl: typeof body.formUrl === 'string' && body.formUrl.trim() ? body.formUrl.trim() : null,
          idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : '', consent: body.consent,
          mode: body.mode === 'SUBMIT' ? 'SUBMIT' : body.mode === undefined || body.mode === 'REHEARSAL' ? 'REHEARSAL' : body.mode as never, submitConsent: body.submitConsent });
        if (result.created) setImmediate(runPrefillWorker);
        return send(response, result.created ? 202 : 200, { data: result.record });
      } catch (error) {
        if (!(error instanceof PrefillError)) throw error;
        const statusCode = error.code === 'VALIDATION' ? 400 : error.code === 'NOT_FOUND' ? 404 : error.code === 'PREFILL_DISABLED' ? 403 : 409;
        return send(response, statusCode, { error: { code: error.code, message: error.message } });
      }
    }

    // IA-3d: the guided employer handoff for a session. Every material brought along must already be APPROVED by the user.
    const sessionFill = url.pathname.match(/^\/api\/v1\/instant-apply\/sessions\/([0-9a-f-]{36})\/fill-data$/i);
    if (sessionFill && method === 'GET') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Instant Apply requires an authenticated tenant session.' } });
      const session = await instantApply.getSession(sessionFill[1], userId, tenantId);
      if (!session) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Intake session not found.' } });
      const profile = await candidateProfiles.getSessionProfile(userId, tenantId, session.id);
      if (!profile) return send(response, 409, { error: { code: 'PROFILE_REQUIRED', message: 'Select a candidate profile for this job before filling a form.' } });
      // Only what the user confirmed: verified facts, and approved drafts made from the profile version this session uses.
      const facts = (await candidateProfiles.getSessionFacts(userId, tenantId, session.id)).filter((fact) => fact.verified);
      const materials = (await persistence.listApprovedSessionMaterials(session.id, userId, tenantId))
        .filter((material) => material.profileId === profile.profileId && material.profileVersion === profile.version);
      const materialKeys: Record<string, string[]> = { COVER_LETTER: ['cover letter'], TAILORED_CV: ['resume', 'cv'] };
      // Saved answers follow the same autopilot switches as the server rehearsal (off by default). The extension fills
      // them in the user's own signed-in tab, so no external login ever reaches JobPilot.
      const flags = autopilotFlagsFromEnv();
      const categoryKeys: Record<string, string> = { WORK_AUTHORIZATION: 'authorized to work', VISA_SPONSORSHIP: 'sponsorship', SALARY: 'salary',
        NOTICE_PERIOD: 'notice period', RELOCATION: 'relocation', EEO_GENDER: 'gender', EEO_RACE_ETHNICITY: 'ethnicity', EEO_VETERAN: 'veteran', EEO_DISABILITY: 'disability' };
      const savedAnswers = (flags.reuseAnswers || flags.sensitiveDefaults ? await applicationAnswers.forPlanning(userId, tenantId) : [])
        .flatMap((item) => item.question && flags.reuseAnswers ? [{ key: item.question, value: item.answer }]
          : item.category && flags.sensitiveDefaults ? [{ key: categoryKeys[item.category], value: item.answer }] : []);
      const seen = new Set<string>();
      // Approved screening answers fill the matching question on the employer form.
      const approvedAnswers = materials.filter((material) => material.type === 'SCREENING_ANSWERS').flatMap((material) => parseScreeningContent(material.content));
      const withResume = await fillFacts(userId, tenantId, facts.map((fact) => ({ key: fact.key, value: fact.value, verified: true })));
      const fields = [...withResume.map((fact) => ({ key: fact.key, value: fact.value })), ...approvedAnswers,
        ...materials.flatMap((material) => (materialKeys[material.type] ?? []).map((key) => ({ key, value: material.content }))), ...savedAnswers]
        .filter((field) => !seen.has(field.key) && seen.add(field.key)); // newest approved draft per key wins
      return send(response, 200, { data: { instantApplySessionId: session.id, fields, automatedSubmission: false } });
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
      const mimeType = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const document = await cvStorage.upload(userId, tenantId, name, mimeType, bytes);
      return send(response, 201, { data: document });
    }

    const cvDelete = url.pathname.match(/^\/api\/v1\/profile\/cv\/([^/]+)$/);
    if (cvDelete && method === 'DELETE') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'CV documents require an authenticated account.' } });
      const documentId = decodeURIComponent(cvDelete[1]);
      await cvStorage.delete(userId, tenantId, documentId);
      await candidateProfiles.refreshProfilesForCvDocument(userId,tenantId,documentId);
      return send(response, 200, { data: { deleted: true } });
    }

    if (url.pathname === '/api/v1/jobs' && method === 'GET') {
      const query = (url.searchParams.get('query') ?? '').trim().slice(0, 100);
      const location = (url.searchParams.get('location') ?? '').trim().slice(0, 100);
      const workMode = (url.searchParams.get('workMode') ?? '').trim().toUpperCase();
      if (workMode && !['REMOTE', 'HYBRID', 'ONSITE', 'UNKNOWN'].includes(workMode)) {
        return send(response, 400, { error: { code: 'VALIDATION', message: 'workMode is not recognized.' } });
      }
      const limit = boundedInteger(url.searchParams.get('limit'), 20, 1, 50);
      const offset = boundedInteger(url.searchParams.get('offset'), 0, 0, 10_000);
      const { rows, total } = await persistence.listJobs({ query, location, workMode, limit, offset });
      return send(response, 200, { data: rows, pagination: { limit, offset, total, hasMore: offset + rows.length < total } });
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

    if (url.pathname === '/api/v1/admin/job-sources/health' && method === 'GET') {
      const configuredToken = process.env.JOBPILOT_ADMIN_TOKEN ?? '';
      const providedToken = typeof request.headers['x-admin-token'] === 'string' ? request.headers['x-admin-token'] : '';
      if (!configuredToken || !providedToken || !safeTokenEqual(configuredToken, providedToken)) return send(response, 403, { error: { code: 'ADMIN_REQUIRED', message: 'Admin access is not configured or authorized.' } });
      const rows = await persistence.listJobSources();
      return send(response, 200, { data: rows });
    }


    // Outcome-event routes manage user review/corrections only. Provider ingestion
    // must call OutcomeService from a trusted server-side adapter, never a browser.
    if (url.pathname === '/api/v1/outcomes' && method === 'GET') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Outcome events require an authenticated account.' } });
      return send(response, 200, { data: await outcomeService.listForUser(userId, tenantId) });
    }

    const outcomeMatch = url.pathname.match(/^\/api\/v1\/outcomes\/([^/]+)$/);
    if (outcomeMatch && method === 'PATCH') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Outcome corrections require an authenticated account.' } });
      const body = await readJson(request);
      if (!isApplicationOutcomeType(body.outcomeType) || body.outcomeType === 'AMBIGUOUS') {
        return send(response, 400, { error: { code: 'VALIDATION', message: 'Choose a specific, supported outcome type.' } });
      }
      if (body.applicationId !== undefined && typeof body.applicationId !== 'string') {
        return send(response, 400, { error: { code: 'VALIDATION', message: 'applicationId must be a string when supplied.' } });
      }
      const event = await outcomeService.correct(decodeURIComponent(outcomeMatch[1]), userId, tenantId, {
        outcomeType: body.outcomeType,
        ...(typeof body.applicationId === 'string' ? { applicationId: body.applicationId } : {}),
        reason: typeof body.reason === 'string' ? body.reason : '',
      });
      return send(response, 200, { data: event });
    }

    const outcomeDismissMatch = url.pathname.match(/^\/api\/v1\/outcomes\/([^/]+)\/dismiss$/);
    if (outcomeDismissMatch && method === 'POST') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Outcome updates require an authenticated account.' } });
      const body = await readJson(request);
      await outcomeService.dismiss(decodeURIComponent(outcomeDismissMatch[1]), userId, tenantId, typeof body.reason === 'string' ? body.reason : '');
      return send(response, 200, { data: { dismissed: true } });
    }

    if (outcomeMatch && method === 'DELETE') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Outcome deletion requires an authenticated account.' } });
      const body = await readJson(request);
      await outcomeService.delete(decodeURIComponent(outcomeMatch[1]), userId, tenantId, typeof body.reason === 'string' ? body.reason : '');
      return send(response, 200, { data: { deleted: true } });
    }

    if (url.pathname === '/api/v1/applications' && method === 'GET') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Applications require an authenticated tenant.' } });
      return send(response, 200, { data: await service.listForUser(userId, tenantId) });
    }

    if (url.pathname === '/api/v1/applications' && method === 'POST') {
      const body = await readJson(request);
      const idempotencyHeader = request.headers['idempotency-key'];
      const application = await service.create({ userId, jobTitle: body.jobTitle as string, companyName: body.companyName as string }, typeof idempotencyHeader === 'string' ? idempotencyHeader : undefined, tenantId);
      return send(response, 201, { data: application });
    }

    const statusMatch = url.pathname.match(/^\/api\/v1\/applications\/([^/]+)\/status$/);
    if (statusMatch && method === 'PATCH') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Applications require an authenticated tenant.' } });
      const body = await readJson(request);
      if (!isApplicationStatus(body.status)) return send(response, 400, { error: { code: 'VALIDATION', message: 'status is not recognized.' } });
      return send(response, 200, { data: await service.transition(decodeURIComponent(statusMatch[1]), userId, body.status, tenantId) });
    }

    const match = url.pathname.match(/^\/api\/v1\/applications\/([^/]+)$/);
    if (match && method === 'GET') {
      if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Applications require an authenticated tenant.' } });
      return send(response, 200, { data: await service.getForUser(decodeURIComponent(match[1]), userId, tenantId) });
    }

    return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
  } catch (error) {
    if (error instanceof OutcomeError) {
      const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'VALIDATION' ? 400 : 409;
      return send(response, status, { error: { code: error.code, message: error.message } });
    }
    if (error instanceof ExtensionAuthError) {
      const status = error.code === 'VALIDATION' ? 400 : error.code === 'SCOPE_INVALID' ? 403 : 401;
      const code = error.code === 'SCOPE_INVALID' ? 'SCOPE_INVALID' : error.code === 'VALIDATION' ? 'VALIDATION' : 'AUTH_INVALID';
      const message = code === 'VALIDATION' ? 'The extension authorization request is invalid.'
        : code === 'SCOPE_INVALID' ? 'The requested extension permissions are not allowed.'
        : 'The extension authorization code or token is invalid or expired.';
      return send(response, status, { error: { code, message } });
    }
    if (error instanceof InstantApplyError) {
      const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'CONFLICT' ? 409 : 400;
      return send(response, status, { error: { code: error.code, message: error.message } });
    }
    if (error instanceof GenerationPolicyError) {
      const status = error.code === 'GENERATION_DISABLED' || error.code === 'CONSENT_REQUIRED' ? 403 : 409;
      return send(response, status, { error: { code: error.code, message: error.message } });
    }
    if (error instanceof CandidateProfileError) {
      const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'VALIDATION' ? 400
        : error.code === 'GENERATION_DISABLED' || error.code === 'CONSENT_REQUIRED' ? 403 : 409;
      return send(response, status, { error: { code: error.code, message: error.message } });
    }
    if (error instanceof ExecutionSettingsError) {
      return send(response, error.code === 'NOT_FOUND' ? 404 : 400, { error: { code: error.code, message: error.message } });
    }
    if (error instanceof ApplicationError) {
      const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'VALIDATION' ? 400 : 409;
      return send(response, status, { error: { code: error.code, message: error.message } });
    }
    if (error instanceof IdentityError) {
      const status = error.code === 'VALIDATION' || error.code === 'TOKEN_INVALID' ? 400 : error.code === 'EMAIL_TAKEN' ? 409 : 401;
      const message = error.code === 'VALIDATION' ? 'Provide a valid email and a password of 12–256 characters.' : error.code === 'EMAIL_TAKEN' ? 'An account with that email already exists.' : error.code === 'TOKEN_INVALID' ? 'Token is invalid or expired.' : 'Email or password is incorrect.';
      return send(response, status, { error: { code: error.code, message } });
    }
    if (error instanceof CvStorageError) {
      const status = error.code === 'NOT_FOUND' ? 404 : error.code === 'SCANNER_UNAVAILABLE' ? 503 : error.code === 'INFECTED' ? 422 : 400;
      return send(response, status, { error: { code: error.code, message: error.code === 'VALIDATION' ? 'Upload a valid PDF or DOCX CV no larger than 5 MB.' : error.code === 'SCANNER_UNAVAILABLE' ? 'CV scanning is unavailable; upload was rejected.' : error.code === 'INFECTED' ? 'CV was rejected by malware scanning.' : 'CV document not found.' } });
    }
    if (error instanceof SyntaxError) return send(response, 400, { error: { code: 'INVALID_JSON', message: 'Request body must be valid JSON.' } });
    if (error instanceof TypeError && error.message.startsWith('Invalid')) return send(response, 400, { error: { code: 'VALIDATION', message: error.message } });
    if (error instanceof Error && error.message === 'BODY_TOO_LARGE') return send(response, 413, { error: { code: 'BODY_TOO_LARGE', message: 'Request body exceeds the allowed size.' } });
    // Log correlation metadata only; exception messages/stacks may contain user or provider data.
    console.error('Unhandled API error', { requestId, errorName: error instanceof Error ? error.name : 'UnknownError' });
    return send(response, 500, { error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error.' } });
  }
});

function readBearerToken(value: string | string[] | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = value.match(/^Bearer ([A-Za-z0-9_-]{43})$/);
  return match?.[1];
}
function cryptoRandomId(): string { return randomUUID(); }
async function assessSessionRequirements(session: { id: string; job: { requirements?: string[] } | null }, facts: any[], userId: string, tenantId: string) {
  const answers = (await persistence.listRequirementAnswers(session.id, userId, tenantId))
    .map((row): RequirementAnswer => ({ index: row.requirementIndex, text: row.text, status: row.status, factId: row.factId }));
  return assessRequirements(session.job?.requirements ?? [], facts, answers);
}
function readMatchPreferences(body: Record<string, unknown>) {
  const strings = (value: unknown, max: number) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, max) : [];
  return { keywords: strings(body.keywords, 30), preferredLocations: strings(body.preferredLocations, 10), preferredWorkModes: strings(body.preferredWorkModes, 4) };
}
/**
 * Uses the configured model when available and falls back to the deterministic template on any failure.
 * The model only sees facts the user linked to this job's requirements.
 */
async function draftWithModelOrTemplate<T extends { content: string; claims: unknown[]; warnings: string[] }>(purpose: GenerationPurpose,
  job: { title: string; company: string; description?: string | null }, assessments: ReturnType<typeof assessRequirements>,
  facts: Parameters<typeof linkedEvidence>[1], template: () => T) {
  if (!textGeneration) return { ...template(), generator: { kind: 'TEMPLATE' as const } };
  const evidence = linkedEvidence(assessments, facts)
    .map(({ requirement, fact }) => ({ requirement, fact: { id: fact.id, key: fact.key, value: fact.value, verified: Boolean(fact.verified) } }));
  try {
    return await generateGroundedMaterial(textGeneration, purpose, job, evidence);
  } catch (error) {
    const fallbackReason = error instanceof GenerationUnavailableError ? error.reason : 'PROVIDER_ERROR';
    const fallback = template();
    return { ...fallback, warnings: [...fallback.warnings, 'AI drafting was unavailable, so this uses the standard template.'], generator: { kind: 'TEMPLATE' as const, fallbackReason } };
  }
}

/** Sends 402 and returns false when the user's plan has no allowance left this month. */
async function withinPlan(response: ServerResponse, userId: string, tenantId: string, kind: 'rehearsal' | 'draft'): Promise<boolean> {
  try { await billing.assertWithinLimit(userId, tenantId, kind); return true; }
  catch (error) {
    if (error instanceof BillingError && error.code === 'PLAN_LIMIT') { send(response, 402, { error: { code: 'PLAN_LIMIT', message: error.message } }); return false; }
    throw error;
  }
}

/**
 * Tailored screening answers: the model answers non-sensitive questions from confirmed facts linked to this job
 * plus the user's structured resume; every answer cites its sources. Any failure uses the deterministic drafter.
 */
async function draftScreeningWithModelOrTemplate(userId: string, tenantId: string, job: { title: string; company: string; description?: string | null },
  questions: string[], assessments: ReturnType<typeof assessRequirements>, facts: Parameters<typeof linkedEvidence>[1]) {
  const template = () => draftScreeningAnswers(questions, assessments, facts);
  if (!textGeneration) return { ...template(), generator: { kind: 'TEMPLATE' as const } };
  const linked = [...new Map(linkedEvidence(assessments, facts).map(({ fact }) => [fact.id, { id: fact.id, key: fact.key, value: fact.value, verified: Boolean(fact.verified) }])).values()];
  const resume = (await resumes.get(userId, tenantId))?.resume;
  const evidence = [...linked, ...(resume ? resumeEvidence(resume).map((item) => ({ ...item, verified: true })) : [])];
  try {
    return await generateScreeningAnswers(textGeneration, job, questions, evidence, (question) => SENSITIVE_QUESTION.test(question));
  } catch (error) {
    const fallbackReason = error instanceof GenerationUnavailableError ? error.reason : 'PROVIDER_ERROR';
    const fallback = template();
    return { ...fallback, warnings: [...fallback.warnings, 'AI drafting was unavailable, so this uses the standard drafter.'], generator: { kind: 'TEMPLATE' as const, fallbackReason } };
  }
}

/** "Q: …\nA: …" blocks from an approved screening-answers material; unanswered questions are skipped. */
function parseScreeningContent(content: string): Array<{ key: string; value: string }> {
  return content.split(/\n\s*\n/).flatMap((block) => {
    const match = block.match(/^Q:\s*([\s\S]+?)\nA:\s*([\s\S]+)$/);
    if (!match || /^\[Needs your input/.test(match[2].trim())) return [];
    const key = normalizeQuestion(match[1]);
    return key.length >= 10 ? [{ key, value: match[2].trim() }] : [];
  });
}

async function saveMaterial<T extends { claims: unknown[]; warnings: string[] }>(userId: string, tenantId: string, link: { jobId?: string; instantApplySessionId?: string },
  type: 'COVER_LETTER' | 'TAILORED_CV' | 'SCREENING_ANSWERS', content: string, draft: T,
  provenance?: { profileId: string; profileVersion: number; generationConsentId: string; sourceFactIds: string[]; sourceCvDocumentId: string | null }) {
  if (provenance && !link.instantApplySessionId) throw new CandidateProfileError('VALIDATION','Generation provenance requires an Instant Apply session.');
  const id = randomUUID();
  try {
    await persistence.saveMaterial({ id, userId, tenantId, jobId: link.jobId, instantApplySessionId: link.instantApplySessionId,
      type, content, claims: draft.claims, warnings: draft.warnings, provenance });
  } catch (error) {
    if (error instanceof GenerationPolicyError) throw new CandidateProfileError(error.code, error.message);
    throw error;
  }
  return { id, type, status: 'NEEDS_USER_REVIEW' as const, ...draft, jobId: link.jobId ?? null, instantApplySessionId: link.instantApplySessionId ?? null,
    profileId: provenance?.profileId ?? null, profileVersion: provenance?.profileVersion ?? null,
    generationConsentId: provenance?.generationConsentId ?? null, materialVersion: 1, sourceFactIds: provenance?.sourceFactIds ?? [], sourceCvDocumentId: provenance?.sourceCvDocumentId ?? null };
}
function boundedInteger(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}
async function rateLimit(response: ServerResponse, key: string, limit: number, windowMs: number): Promise<boolean> {
  if (await store.consumeRateLimit(key, limit, windowMs)) return true;
  response.setHeader('retry-after', String(Math.ceil(windowMs / 1000)));
  send(response, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again later.' } });
  return false;
}
function isValidOrigin(originHeader: string | undefined, hostHeader: string | undefined): boolean {
  if (!originHeader) return !isProduction;
  try {
    const origin = new URL(originHeader).origin;
    const expected = process.env.APP_ORIGIN ? new URL(process.env.APP_ORIGIN).origin : `http://${hostHeader ?? 'localhost'}`;
    return origin === expected;
  } catch { return false; }
}
async function deliverAccountToken(purpose: 'EMAIL_VERIFY' | 'PASSWORD_RESET', issued: IssuedAccountToken): Promise<void> {
  const endpoint = process.env.EMAIL_DELIVERY_URL;
  const token = process.env.EMAIL_DELIVERY_TOKEN;
  if (!endpoint || !token) {
    if (isProduction) throw new Error('Email delivery is not configured.');
    return; // local development exposes one-time tokens in the response only
  }
  const payload = JSON.stringify({ to: issued.email, template: purpose === 'EMAIL_VERIFY' ? 'jobpilot-email-verification' : 'jobpilot-password-reset', token: issued.token, expiresAt: issued.expiresAt });
  // The stable idempotency key lets compatible delivery gateways suppress duplicate sends on retry.
  const idempotencyKey = createHash('sha256').update(`${purpose}:${issued.token}`).digest('hex');
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
        body: payload,
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) return;
      if (response.status < 500 || attempt === 1) throw new Error(`Email delivery provider returned HTTP ${response.status}.`);
      lastError = new Error(`Email delivery provider returned HTTP ${response.status}.`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Email delivery provider returned HTTP ') && !/HTTP 5\d\d\./.test(error.message)) throw error;
      lastError = error;
      if (attempt === 1) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  // Never include provider response bodies, auth headers, or the one-time token in errors/logs.
  throw new Error(`Email delivery failed after bounded retries (${lastError instanceof Error ? lastError.name : 'unknown error'}).`);
}
function cleanText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new TypeError(`Invalid ${field}: expected 1-${max} characters.`);
  return value.trim();
}
function sendHtml(response: ServerResponse, html: string, nonce: string): void {
  response.statusCode = 200;
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'no-referrer');
  response.setHeader('x-frame-options', 'DENY');
  response.setHeader('content-security-policy', `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`);
  response.end(html);
}
function setJsonHeaders(response: ServerResponse): void {
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'no-referrer');
}
function safeTokenEqual(expected: string, actual: string): boolean {
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(actual).digest();
  return timingSafeEqual(a, b);
}

function send(response: ServerResponse, status: number, body: unknown): void { response.statusCode = status; response.end(JSON.stringify(body)); }
function setSessionCookie(response: ServerResponse, token: string, expiresAt: string): void {
  const maxAge = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
  response.setHeader('set-cookie', `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${isProduction ? '; Secure' : ''}`);
}
function clearSessionCookie(response: ServerResponse): void { response.setHeader('set-cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${isProduction ? '; Secure' : ''}`); }
function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  for (const part of (cookieHeader ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return decodeURIComponent(part.slice(separator + 1).trim());
  }
  return undefined;
}
async function readJson(request: IncomingMessage, maxBytes = MAX_JSON_BYTES): Promise<Record<string, unknown>> {
  const raw = await readRaw(request, maxBytes);
  const parsed: unknown = JSON.parse(raw.toString('utf8') || '{}');
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new ApplicationError('Request body must be a JSON object.', 'VALIDATION');
  return parsed as Record<string, unknown>;
}
async function readRaw(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error('BODY_TOO_LARGE');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}

server.listen(port, host, () => {
  console.log(`JobPilot API listening on ${host}:${port}`);
  // A test-only switch lets recovery tests prove that committed outbox work survives process restart.
  if (!disableTestInstantApplyWorker) {
    // Resume durable intake work left pending by a previous process.
    void instantApply.processPending().catch(() => console.error('Instant Apply worker failed to claim work.'));
    runPrefillWorker();
    const workerPoll = setInterval(() => {
      void instantApply.processPending().catch(() => console.error('Instant Apply worker failed to claim work.'));
      runPrefillWorker();
    }, 5_000);
    workerPoll.unref();
  }
  if (!isProduction) console.log('Local SQLite development persistence enabled. Do not expose this adapter publicly.');
});
function shutdown(): void { server.close(() => { store.close(); process.exit(0); }); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

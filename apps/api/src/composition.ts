/**
 * Composition root for the API process: every service is constructed here once, and route modules import
 * what they need. Startup checks for production configuration also live here.
 */
import { AutoFixService } from '../../../packages/ats-cv-check/src/autofix-service.ts';
import { CvCheckService } from '../../../packages/ats-cv-check/src/cv-check-service.ts';
import { vectorSearchFromEnv } from '../../../packages/vector-search/src/embedder.ts';
import { SimilarJobs } from '../../../packages/vector-search/src/similar-jobs.ts';
import { VectorIndex } from '../../../packages/vector-search/src/vector-index.ts';
import { SourceSuggestions } from '../../../packages/persistence/src/source-suggestions.ts';
import { MatchCoach } from '../../../packages/scoring/src/match-coach.ts';
import { isAbsolute } from 'node:path';
import { ApplicationService } from '../../../packages/applications/src/application-service.ts';
import { AuthService } from '../../../packages/identity/src/auth-service.ts';
import { openDatabase } from '../../../packages/persistence/src/open-database.ts';
import { ApiPersistence } from '../../../packages/persistence/src/api-persistence.ts';
import { CvStorageService } from '../../../packages/storage/src/cv-storage.ts';
import { CvImportService } from '../../../packages/cv-import/src/cv-import-service.ts';
import { aiFromEnv } from '../../../packages/composition/src/ai-runtime.ts';
import { aiFor } from '../../../packages/generation/src/text-generation.ts';
import { OwnAiKeyService, ownAiOptionsFromEnv } from '../../../packages/own-ai/src/own-ai-service.ts';
import { OutcomeService } from '../../../packages/outcomes/src/outcome-service.ts';
import { createHash } from 'node:crypto';
import { ExecutionSettingsService } from '../../../packages/execution/src/execution-settings.ts';
import { CandidateProfileService } from '../../../packages/candidate-profiles/src/candidate-profile-service.ts';
import { InstantApplyService } from '../../../packages/instant-apply/src/instant-apply-service.ts';
import { GoogleSignInService } from '../../../packages/identity/src/google-sign-in-service.ts';
import { GoogleOidcProvider } from '../../../packages/identity/src/oidc-provider.ts';
import { AgentService } from '../../../packages/agents/src/agent-service.ts';
import { SupportAccessService } from '../../../packages/identity/src/support-access-service.ts';
import { UserAdminService } from '../../../packages/identity/src/user-admin-service.ts';
import { ExtensionAuthService } from '../../../packages/identity/src/extension-auth-service.ts';
import { emailSenderFromEnv } from '../../../packages/email/src/email-sender.ts';
import { createAccountRuntime } from '../../../packages/composition/src/account-runtime.ts';
import { createPrefillRuntime, mergeResumeFacts, type FillFact } from '../../../packages/composition/src/prefill-runtime.ts';
import { createPipelineService, createScoringService, readPipelineCaps } from '../../../packages/composition/src/scoring-runtime.ts';
import { FillAccuracyService } from '../../../packages/browser-prefill/src/fill-accuracy.ts';
import { OutreachService } from '../../../packages/outreach/src/outreach-service.ts';
import { OpportunityService } from '../../../packages/opportunities/src/opportunity-service.ts';
import { searchFromEnv } from '../../../packages/outreach/src/search.ts';
import { readRetentionDays, SearchChatService } from '../../../packages/search-chat/src/search-chat-service.ts';
import { readThresholds, SystemStatus } from '../../../packages/observability/src/status.ts';
import { ActivityRecorder, RetentionService } from '../../../packages/observability/src/retention.ts';
import { MatchStatsService } from '../../../packages/observability/src/matches.ts';
import { Metrics, readMetricsToken } from '../../../packages/observability/src/metrics.ts';
import { errorReporterFromEnv } from '../../../packages/observability/src/errors.ts';
import { fetchPublicJobPage } from '../../../packages/extraction/src/public-job-fetch.ts';
import { SecretBox } from '../../../packages/security/src/secret-box.ts';
import { ApiTokenService } from '../../../packages/identity/src/api-token-service.ts';
import { createRemoteApplyRuntime } from '../../../packages/composition/src/remote-apply-runtime.ts';
import { logger } from './http/log.ts';

/** SQLite or PostgreSQL (open-database.ts): DATABASE_URL picks PostgreSQL. */
export const store = await openDatabase();
export const persistence = new ApiPersistence(store);
/** Hybrid search (docs/features/hybrid-search.md): null unless JOBPILOT_VECTOR_SEARCH is set. Misconfiguration stops start-up. */
const vectorConfig = vectorSearchFromEnv();
export const similarJobs = vectorConfig ? new SimilarJobs(VectorIndex.open(store), vectorConfig, persistence) : null;
/** Boards behind pasted job links, which can become sources for everyone (docs/features/job-sources.md). */
export const sourceSuggestions = new SourceSuggestions(store);
export const service = new ApplicationService(store);
export const auth = new AuthService(store);
export const extensionAuth = new ExtensionAuthService(store);
/** Personal access tokens for MCP clients and scripts (docs/features/remote-apply.md §MCP). */
export const apiTokens = new ApiTokenService(store);
export const userAdmin = new UserAdminService(store);
export const supportAccess = new SupportAccessService(store, userAdmin);
export const agents = new AgentService(store, userAdmin);
/** Null when Google sign-in is not configured; the login page then shows email and password only. */
export const googleSignIn = googleSignInFromEnv();
export const cvStorage = new CvStorageService(store);
export const outcomeService = new OutcomeService(store);
export const executionSettings = new ExecutionSettingsService(store);
export const candidateProfiles = new CandidateProfileService(store);
// Optional AI drafting; null unless explicitly configured (see docs/llm-strategy.md). Templates are the fallback.
// Shared, database-backed daily budget: one count with the worker, kept across restarts (docs/operations/ai-budget.md).
// Users may also bring their own AI key (JOBPILOT_OWN_AI_KEYS=true; docs/features/own-ai-key.md): textGeneration then
// routes each user's calls to their key or to the platform model.
export const ownAiKeys = new OwnAiKeyService(store, ownAiOptionsFromEnv());
export const textGeneration = aiFromEnv(store, process.env, ownAiKeys);
/**
 * Whether an AI call would go through for this user right now (lists show "AI is paused for today" before anyone
 * clicks): OK, USER_LIMIT (their share, or their own key's daily cap, is used), DAILY_LIMIT (everyone's is) or OFF.
 */
export async function aiToday(userId: string): Promise<'OK' | 'USER_LIMIT' | 'DAILY_LIMIT' | 'OFF'> {
  const ai = await aiFor(textGeneration, userId);
  return ai ? ai.budget.standing(userId) : 'OFF';
}

// The fixture adapter is available only to explicit NODE_ENV=test integration runs.
// It is pinned to example.com and never changes production URL validation or fetching.
export const useInstantApplyTestFixture = process.env.NODE_ENV === 'test'
  && process.env.JOBPILOT_TEST_INSTANT_APPLY_FIXTURE === '1';
let failOnceAttempts = 0;
export const instantApply = new InstantApplyService(store, useInstantApplyTestFixture ? {
  validateUrl: async (value) => {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'example.com' || url.port || url.username || url.password) {
      throw new Error('Test fixture accepts only HTTPS URLs on example.com.');
    }
    return url;
  },
  maxAttempts: process.env.NODE_ENV === 'test' ? 1 : 5,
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
// Shared with `pnpm worker`; outside tests the API only queues rehearsals and the worker runs them.
// Encryption at rest for sensitive answers; null (and sensitive defaults off) without a key. No external logins are stored.
export const secretBox = SecretBox.fromEnv();
export const { service: prefill, resumes, applicationAnswers } = createPrefillRuntime(store);
// Fill the resume from an uploaded CV, rules only (docs/features/cv-import.md).
export const cvImport = new CvImportService(cvStorage, resumes, undefined, textGeneration);
/** CV check (docs/features/cv-check.md): score, job match and ATS reading; reads only. */
export const cvCheck = new CvCheckService({ resumes, persistence, sessions: instantApply, cvImport });
/** AutoFix: a rewrite of one point or the summary that adds nothing, applied only when the user accepts it. */
export const cvAutoFix = new AutoFixService({ resumes, candidateProfiles, generation: textGeneration });
// Billing (Paystack, off unless configured) and account export/deletion; shared with apps/admin-cli.
export const { billing, accountData } = createAccountRuntime(store, { applicationAnswers, cvStorage });
// Fit scores, saved searches, recommendations and the queue (docs/features/recommendations.md). Shares the drafting model and its budget.
export const scoring = createScoringService(store, resumes, textGeneration);
/** Suggests one search change to users with no matches; never changes anything itself (docs/features/match-coach.md). */
export const matchCoach = new MatchCoach(store, scoring, persistence);
// Hands-off pipeline (docs/features/pipeline.md). The worker runs it; the API uses it for bulk "Prepare" and status.
export const pipeline = createPipelineService(store, { scoring, instantApply, prefill, candidateProfiles, billing });
export const pipelineCaps = readPipelineCaps();
// Remote apply (docs/features/remote-apply.md): job links from Telegram or an MCP client. The API stores requests and
// Telegram updates; the worker advances them, so a webhook answers fast and survives restarts.
export const { remoteApply, links: telegramLinks, telegram } = createRemoteApplyRuntime(store, { instantApply, candidateProfiles, prefill, billing, executionSettings });
// Form-fill accuracy from users' reviews (docs/features/fill-accuracy.md).
export const fillAccuracy = new FillAccuracyService(store);
// Warm intro (docs/features/warm-intro.md): contacts from the posting, a page the user chose, or web search; drafts
// written with the drafting model. Never sends anything.
export const outreach = new OutreachService(store, {
  sessionJob: async (userId, tenantId, sessionId) => {
    const session = await instantApply.getSession(sessionId, userId, tenantId);
    if (!session?.job) return null;
    return { title: session.job.title, company: session.job.company, description: session.job.description, url: session.job.finalUrl || session.sourceUrl };
  },
  profile: (userId, tenantId) => scoring.profileFor(userId, tenantId),
  fetchPageText: async (url) => {
    const page = await fetchPublicJobPage(url);
    const text = page.html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/[ \t]+/g, ' ');
    return { finalUrl: page.finalUrl, text: text.slice(0, 60_000) };
  },
  generation: textGeneration,
  search: searchFromEnv(),
});
// Opportunities (docs/features/opportunities.md): scholarships, grants and fellowships from official pages. Pages are
// read with rules, never AI, and nothing is ever written for the application. Tests read a fixed page on example.org.
export const opportunities = new OpportunityService(store, {
  fetchPage: process.env.NODE_ENV === 'test' && process.env.JOBPILOT_TEST_OPPORTUNITY_FIXTURE === '1'
    ? async (url) => {
      if (new URL(url).hostname !== 'scholarship.example.org') throw new Error('Test fixture reads only scholarship.example.org.');
      return { finalUrl: url, html: OPPORTUNITY_FIXTURE_PAGE };
    }
    : (url) => fetchPublicJobPage(url),
});
// Search chat (docs/features/search-chat.md): describe the job you want; history kept 30 days; memory only on "yes".
export const searchChat = new SearchChatService(store, { scoring, generation: textGeneration, retentionDays: readRetentionDays() });
export const fillFacts = (userId: string, tenantId: string, facts: FillFact[]) => mergeResumeFacts(resumes, userId, tenantId, facts);
export const runPrefillWorker = () => { void prefill.processPending().catch(() => logger.error('Prefill worker failed to claim work.')); };
export const port = Number(process.env.PORT || 3000);
export const isProduction = process.env.NODE_ENV === 'production';
// Production API processes only accept and persist work. Inline execution is a test harness compatibility path.
export const enableInlineTestWorker = process.env.NODE_ENV === 'test'
  && process.env.JOBPILOT_DISABLE_INSTANT_APPLY_WORKER !== '1';
// Containers need a non-loopback bind; local development remains loopback-only.
// `||`, not `??`: an empty HOST= line in .env must not mean "every interface".
export const host = process.env.HOST || (isProduction ? '0.0.0.0' : '127.0.0.1');

/** SMTP (Gmail, Brevo, …) or a delivery webhook; null outside production means emails are skipped and tokens shown in responses. */
export const emailSender = emailSenderFromEnv(process.env, isProduction);

// Monitoring (docs/operations/monitoring.md): per-module status, retention, Prometheus metrics, error reports.
export const systemStatus = new SystemStatus(store, async () => ({
  // The shared count in the database (API and worker together), not just this process.
  ai: await (async () => { const platform = await aiFor(textGeneration, null); return platform ? { configured: true, ...await platform.budget.usage() } : null; })(),
  email: Boolean(emailSender),
  search: outreach.searchAvailable,
  scanner: cvStorage.scanner,
  converter: cvStorage.converter,
}), readThresholds());
export const retention = new RetentionService(store);
/** Matches per user (median, zero-match users). */
export const matchStats = new MatchStatsService(store);
/** One row per user per active day, for retention. */
export const activity = new ActivityRecorder(store);
export const metrics = new Metrics({ status: systemStatus, retention, matches: matchStats, service: 'api' });
/** /metrics is off unless this is set (at least 32 characters). */
export const metricsToken = readMetricsToken();
export const errorReporter = await errorReporterFromEnv('api');

if (isProduction) {
  if (!process.env.APP_ORIGIN) throw new Error('APP_ORIGIN is required in production for CSRF validation.');
  if (!emailSender) throw new Error('Configure email in production: SMTP_HOST, SMTP_USER, SMTP_PASSWORD and EMAIL_FROM (docs/operations/email.md), or EMAIL_DELIVERY_URL and EMAIL_DELIVERY_TOKEN.');
  // Sensitive saved answers (salary, visa, …) are encrypted with this key; without it they could not be saved.
  if (!process.env.JOBPILOT_DATA_ENCRYPTION_KEY) throw new Error('Set JOBPILOT_DATA_ENCRYPTION_KEY in production (pnpm data-key:generate; docs/operations/encryption-keys.md).');
  if (!process.env.CV_STORAGE_DIR || !isAbsolute(process.env.CV_STORAGE_DIR)) throw new Error('Set CV_STORAGE_DIR to an absolute private storage path in production.');
}

function googleSignInFromEnv(): GoogleSignInService | null {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  const redirectUri = process.env.GOOGLE_OAUTH_REDIRECT_URI?.trim();
  const configured = [clientId, clientSecret, redirectUri].filter(Boolean).length;
  if (configured === 0) return null;
  if (configured !== 3) throw new Error('Set all of GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET and GOOGLE_OAUTH_REDIRECT_URI, or none.');
  const redirect = new URL(redirectUri!);
  if (redirect.pathname !== '/api/v1/auth/google/callback') throw new Error('GOOGLE_OAUTH_REDIRECT_URI must end with /api/v1/auth/google/callback.');
  if (process.env.NODE_ENV === 'production' && redirect.protocol !== 'https:') throw new Error('GOOGLE_OAUTH_REDIRECT_URI must use https in production.');
  // A local fake issuer exists for the integration test only; production always talks to Google.
  const testIssuer = process.env.NODE_ENV === 'test' ? process.env.JOBPILOT_OIDC_TEST_ISSUER : undefined;
  return new GoogleSignInService(store, new GoogleOidcProvider({
    clientId: clientId!, clientSecret: clientSecret!, redirectUri: redirect.toString(),
    ...(testIssuer ? { issuer: testIssuer, allowInsecureIssuer: true } : {}),
  }));
}

/** The page JOBPILOT_TEST_OPPORTUNITY_FIXTURE=1 returns (tests only). Its dates are written relative to the run's year. */
const OPPORTUNITY_FIXTURE_PAGE = `<html><head><title>Example Global Masters Scholarship</title><meta property="og:site_name" content="Example Foundation">
<meta name="description" content="Fully funded master's study for African students."></head><body><h1>Example Global Masters Scholarship</h1>
<p>This fully funded scholarship covers tuition and a living stipend for a Master's degree.</p>
<p>Applications close on 15 March ${new Date().getUTCFullYear() + 1}.</p><p>There is no application fee.</p>
<p>You will need a personal statement, two reference letters and your academic transcripts.</p>
<p>Applications written with generative AI tools such as ChatGPT are not permitted and will be disqualified.</p></body></html>`;

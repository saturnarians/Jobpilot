/** Routes: pages. Each function returns NEXT when the request is not one of its routes. */
import { EXTENSION_SCOPES } from '../../../../packages/identity/src/extension-auth-service.ts';
import { renderAccountAiPage, renderAccountConnectionsPage, renderAccountDataPage, renderAccountPage } from '../pages/account.ts';
import { renderExtensionAuthorizePage } from '../pages/extension-authorize.ts';
import { renderLauncherPage } from '../pages/launcher.ts';
import { renderLegalPage } from '../pages/legal.ts';
import { renderLegal } from '../../../../packages/legal/src/legal.ts';
import { renderLoginPage } from '../pages/login.ts';
import { renderResetPasswordPage, renderSignupPage, renderVerifyEmailPage } from '../pages/signup.ts';
import { renderDashboardPage } from '../pages/dashboard.ts';
import { renderWelcomePage } from '../pages/welcome.ts';
import { renderQueuePage } from '../pages/queue.ts';
import { renderApplicationsPage } from '../pages/applications.ts';
import { renderFormFillsPage } from '../pages/form-fills.ts';
import { renderAgentsPage, renderAutomationPage } from '../pages/automation.ts';
import { renderJobsPage } from '../pages/jobs.ts';
import { renderSearchChatPage } from '../pages/search-chat.ts';
import { renderAdminAccountsPage, renderAdminAgentsPage, renderAdminAuditPage, renderAdminPage, renderAdminQueuesPage, renderAdminResultsPage, renderAdminSourcesPage, renderAdminUsersPage } from '../pages/admin.ts';
import { renderResumeCheckPage, renderResumeCvPage, renderResumeExperiencePage, renderResumePage, renderResumeProfilesPage, renderResumeSkillsPage } from '../pages/resume.ts';
import { renderSessionPage } from '../pages/session.ts';
import { auth, googleSignIn } from '../composition.ts';
import { sendHtml, send } from '../http/http.ts';
import { sendThemeStylesheet } from '../http/theme-assets.ts';
import { sendPwaFile } from '../http/pwa.ts';
import { sendReplayScript } from '../http/replay.ts';
import { renderOpportunitiesPage } from '../pages/opportunities.ts';
import { NEXT, type PublicContext } from './context.ts';

/** Signed-in pages without parameters. */
const APP_PAGES: Record<string, () => { html: string; nonce: string }> = {
  '/welcome': renderWelcomePage, '/dashboard': renderDashboardPage, '/queue': renderQueuePage, '/applications': renderApplicationsPage, '/form-fills': renderFormFillsPage,
  '/automation': renderAutomationPage, '/automation/agents': renderAgentsPage, '/jobs': renderJobsPage, '/jobs/chat': renderSearchChatPage, '/opportunities': renderOpportunitiesPage, '/resume': renderResumePage,
  '/resume/experience': renderResumeExperiencePage, '/resume/skills': renderResumeSkillsPage, '/resume/cv': renderResumeCvPage, '/resume/check': renderResumeCheckPage, '/resume/profiles': renderResumeProfilesPage,
  '/account': renderAccountPage, '/account/ai': renderAccountAiPage,
  '/account/connections': renderAccountConnectionsPage, '/account/data': renderAccountDataPage, 
  '/admin': renderAdminPage, '/admin/queues': renderAdminQueuesPage, '/admin/users': renderAdminUsersPage, '/admin/results': renderAdminResultsPage, '/admin/sources': renderAdminSourcesPage,
  '/admin/agents': renderAdminAgentsPage, '/admin/accounts': renderAdminAccountsPage, '/admin/audit': renderAdminAuditPage,
};

export async function pageRoutes(ctx: PublicContext): Promise<unknown> {
  const configuredExtensionId = process.env.JOBPILOT_EXTENSION_ID ?? '';
  const { request, response, url, method, sessionToken } = ctx;
  if ((method === 'GET' || method === 'HEAD') && url.pathname === '/assets/jobpilot.css') {
    const header = request.headers['if-none-match'];
    return sendThemeStylesheet(response, url.searchParams.get('v'), typeof header === 'string' ? header : undefined);
  }
  // PostHog's script, served from here so the CSP never allows outside code (docs/operations/session-replay.md).
  if ((method === 'GET' || method === 'HEAD') && url.pathname === '/assets/replay.js') return sendReplayScript(response);
  // Installing JobPilot as an app (docs/features/pwa.md).
  if ((method === 'GET' || method === 'HEAD') && sendPwaFile(response, url.pathname)) return;
  // Privacy policy and terms: public, no sign-in, no personal data (docs/operations/legal.md).
  if ((method === 'GET' || method === 'HEAD') && (url.pathname === '/privacy' || url.pathname === '/terms')) {
    const name = url.pathname === '/privacy' ? 'privacy' : 'terms';
    const legalPage = renderLegalPage(name, renderLegal(name));
    return sendHtml(response, legalPage.html, legalPage.nonce);
  }
  // The dashboard page itself sends signed-out visitors to /login.
  if (method === 'GET' && url.pathname === '/') {
    response.statusCode = 302;
    response.setHeader('location', '/dashboard');
    return response.end();
  }
  // The launcher pages contain no private data; all session data is loaded through authenticated APIs.
  if (method === 'GET' && (url.pathname === '/signup' || url.pathname === '/verify-email' || url.pathname === '/reset-password')) {
    const page = url.pathname === '/signup' ? renderSignupPage({ googleEnabled: googleSignIn !== null })
      : url.pathname === '/verify-email' ? renderVerifyEmailPage() : renderResetPasswordPage();
    return sendHtml(response, page.html, page.nonce);
  }
  if (method === 'GET' && url.pathname === '/login') {
    const page = renderLoginPage(url.searchParams.get('returnTo'), { googleEnabled: googleSignIn !== null, error: url.searchParams.get('error') });
    return sendHtml(response, page.html, page.nonce);
  }
  const appPage = method === 'GET' ? APP_PAGES[url.pathname] : undefined;
  if (appPage) {
    const page = appPage();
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

  return NEXT;
}

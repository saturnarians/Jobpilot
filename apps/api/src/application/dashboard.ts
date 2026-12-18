/**
 * The signed-in user's dashboard: one read that gathers account, resume, applications and prefill runs, and
 * works out what to do next. Composes existing services only and owns no tables.
 */
import { applicationAnswers, auth, billing, matchCoach, prefill, resumes, scoring, service } from '../composition.ts';
import type { Role } from '../../../../packages/identity/src/auth-service.ts';
import type { RehearsalRecord } from '../../../../packages/browser-prefill/src/prefill-service.ts';

export interface NextAction { id: string; title: string; detail: string; href: string; priority: 'high' | 'normal' }

/** Prefill outcomes that need the person, in the order they should look at them. */
const ATTENTION: Partial<Record<RehearsalRecord['status'], { title: string; detail: string }>> = {
  SUBMISSION_UNKNOWN: { title: 'Check a submission by hand', detail: 'Submit was pressed but no confirmation page was seen. Check the employer site or your email before applying again; it is never retried automatically.' },
  NEEDS_USER_INPUT: { title: 'Answer the questions left for you', detail: 'Sensitive questions and declarations are always left for you to fill.' },
  BLOCKED: { title: 'Finish an application yourself', detail: 'The form stopped at a sign-in page or a verification check. Open it in your browser to continue.' },
  READY_FOR_REVIEW: { title: 'Review a filled form', detail: 'Everything JobPilot could fill is filled. Review it and submit it yourself.' },
};

export type Dashboard = Awaited<ReturnType<typeof buildDashboard>>;

export async function buildDashboard(userId: string, tenantId: string, role: Role) {
  const [email, plan, stored, answers, applications, runs, searches] = await Promise.all([
    auth.emailFor(userId, tenantId), billing.summary(userId, tenantId), resumes.get(userId, tenantId),
    applicationAnswers.list(userId, tenantId), service.listForUser(userId, tenantId), prefill.recentForUser(userId, tenantId, 100),
    scoring.listSearches(userId, tenantId),
  ]);
  // counts() first: it moves PREPARING items whose page has been read to READY, so the list below is current.
  const queueCounts = await scoring.counts(userId, tenantId);
  const noMatches = await scoring.whyNoMatches(userId, tenantId);
  // A coach suggestion is the concrete version of the no-matches advice, so it replaces it on the dashboard.
  const suggestion = noMatches && noMatches.reason !== 'NO_CV' ? await matchCoach.pending(userId, tenantId) : null;

  const resume = stored?.resume;
  const resumeChecks = {
    basics: Boolean(resume?.basics?.name && resume.basics.email),
    work: (resume?.work?.length ?? 0) > 0,
    education: (resume?.education?.length ?? 0) > 0,
    skills: (resume?.skills?.length ?? 0) > 0,
  };
  const byStatus: Record<string, number> = {};
  for (const application of applications) byStatus[application.status] = (byStatus[application.status] ?? 0) + 1;

  const startedSince = (days: number) => applications.filter((application) => Date.parse(application.createdAt) > Date.now() - days * 86_400_000).length;
  const last7Days = startedSince(7);

  const nextActions: NextAction[] = [];
  for (const run of runs) {
    const attention = ATTENTION[run.status];
    if (attention) nextActions.push({ id: `prefill:${run.id}`, title: [attention.title, hostOf(run.formUrl)].filter(Boolean).join(': '), detail: attention.detail, href: `/instant-apply/sessions/${run.sessionId}`,
      priority: run.status === 'SUBMISSION_UNKNOWN' || run.status === 'NEEDS_USER_INPUT' ? 'high' : 'normal' });
  }
  if (queueCounts.READY) nextActions.push({ id: 'queue-ready', title: `Review ${queueCounts.READY} ready application${queueCounts.READY === 1 ? '' : 's'}`,
    detail: 'The job page has been read. Draft and check your materials, then apply.', href: '/queue?status=READY', priority: 'high' });
  if (queueCounts.QUEUED) nextActions.push({ id: 'queue-new', title: `${queueCounts.QUEUED} recommended job${queueCounts.QUEUED === 1 ? '' : 's'} waiting`,
    detail: 'They scored at or above your minimum. Prepare the ones you want, dismiss the rest.', href: '/queue?status=QUEUED', priority: 'normal' });
  // No matches this week: say why and what to change (docs/features/recommendations.md#no-matches).
  if (noMatches?.reason === 'NO_CV') nextActions.push({ id: 'no-matches', title: 'Add your CV to get matches',
    detail: 'Your searches are running, but JobPilot judges fit from your CV, and it is empty. Paste or upload it; matching starts on the next pass.', href: '/resume/cv', priority: 'high' });
  if (noMatches?.reason === 'FEW_RESULTS' && !suggestion) nextActions.push({ id: 'no-matches', title: 'Broaden your search',
    detail: `Your searches find ${noMatches.found} job${noMatches.found === 1 ? '' : 's'} right now. Try a more general job title, or remove the city, remote or pay filter.`, href: '/jobs', priority: 'high' });
  if (noMatches?.reason === 'BELOW_MINIMUM' && !suggestion) nextActions.push({ id: 'no-matches', title: 'No matches this week',
    detail: `Your best fit was ${noMatches.best}/10 and your minimum is ${noMatches.minimum}. Add the skills you have for this role to your CV (projects and courses count), or lower the minimum.`, href: '/resume/skills', priority: 'high' });
  if (stored && searches.length === 0) nextActions.push({ id: 'saved-search', title: 'Save a job search',
    detail: 'JobPilot will score new matches against your resume and queue the best ones for you.', href: '/jobs', priority: 'normal' });
  const missing = Object.entries(resumeChecks).filter(([, done]) => !done).map(([section]) => section);
  if (missing.length && noMatches?.reason !== 'NO_CV') nextActions.push({ id: 'resume', title: stored ? 'Complete your resume' : 'Build your resume',
    detail: `Missing: ${missing.join(', ')}. Forms and tailored answers are filled from it.`, href: missing[0] === 'basics' ? '/resume' : missing[0] === 'skills' ? '/resume/skills' : '/resume/experience', priority: stored ? 'normal' : 'high' });
  if (answers.length === 0) nextActions.push({ id: 'answers', title: 'Save answers to common questions',
    detail: 'Notice period, work authorisation and similar answers are reused across applications.', href: '/automation', priority: 'normal' });
  const limit = plan.limits.rehearsalsPerMonth;
  if (limit !== null && plan.usage.rehearsals >= limit * 0.8) nextActions.push({ id: 'plan', title: 'You are close to this month\'s limit',
    detail: `${plan.usage.rehearsals} of ${limit} form fills used.`, href: '/account', priority: 'normal' });
  nextActions.sort((a, b) => (a.priority === b.priority ? 0 : a.priority === 'high' ? -1 : 1));

  return {
    account: { email, name: resume?.basics?.name ?? null, role, plan: plan.plan, billingEnabled: plan.billingEnabled, usage: plan.usage, limits: plan.limits },
    resume: { exists: Boolean(stored), version: stored?.version ?? 0, updatedAt: stored?.updatedAt ?? null, checks: resumeChecks },
    savedAnswers: answers.length,
    applications: { total: applications.length, byStatus, started: { last7Days, previous7Days: startedSince(14) - last7Days } },
    prefill: runs.map((run) => ({ id: run.id, sessionId: run.sessionId, status: run.status, mode: run.mode, submitted: run.submitted,
      site: hostOf(run.formUrl), needsYou: run.status in ATTENTION, updatedAt: run.updatedAt })),
    queue: { counts: queueCounts, savedSearches: searches.length },
    nextActions,
    suggestion,
  };
}

function hostOf(value: string): string {
  try { return new URL(value).hostname; } catch { return ''; }
}

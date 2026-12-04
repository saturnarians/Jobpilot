/**
 * The signed-in user's dashboard: one read that gathers account, resume, applications and prefill runs, and
 * works out what to do next. Composes existing services only and owns no tables.
 */
import { applicationAnswers, auth, billing, prefill, resumes, service } from '../composition.ts';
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

export async function buildDashboard(userId: string, tenantId: string, role: Role) {
  const [email, plan, stored, answers, applications, runs] = await Promise.all([
    auth.emailFor(userId, tenantId), billing.summary(userId, tenantId), resumes.get(userId, tenantId),
    applicationAnswers.list(userId, tenantId), service.listForUser(userId, tenantId), prefill.recentForUser(userId, tenantId, 20),
  ]);

  const resume = stored?.resume;
  const resumeChecks = {
    basics: Boolean(resume?.basics?.name && resume.basics.email),
    work: (resume?.work?.length ?? 0) > 0,
    education: (resume?.education?.length ?? 0) > 0,
    skills: (resume?.skills?.length ?? 0) > 0,
  };
  const byStatus: Record<string, number> = {};
  for (const application of applications) byStatus[application.status] = (byStatus[application.status] ?? 0) + 1;

  const nextActions: NextAction[] = [];
  for (const run of runs) {
    const attention = ATTENTION[run.status];
    if (attention) nextActions.push({ id: `prefill:${run.id}`, ...attention, href: `/instant-apply/sessions/${run.sessionId}`,
      priority: run.status === 'SUBMISSION_UNKNOWN' || run.status === 'NEEDS_USER_INPUT' ? 'high' : 'normal' });
  }
  const missing = Object.entries(resumeChecks).filter(([, done]) => !done).map(([section]) => section);
  if (missing.length) nextActions.push({ id: 'resume', title: stored ? 'Complete your resume' : 'Build your resume',
    detail: `Missing: ${missing.join(', ')}. Forms and tailored answers are filled from it.`, href: '/resume', priority: stored ? 'normal' : 'high' });
  if (answers.length === 0) nextActions.push({ id: 'answers', title: 'Save answers to common questions',
    detail: 'Notice period, work authorisation and similar answers are reused across applications.', href: '/resume', priority: 'normal' });
  const limit = plan.limits.rehearsalsPerMonth;
  if (limit !== null && plan.usage.rehearsals >= limit * 0.8) nextActions.push({ id: 'plan', title: 'You are close to this month\'s limit',
    detail: `${plan.usage.rehearsals} of ${limit} form fills used.`, href: '/account', priority: 'normal' });
  nextActions.sort((a, b) => (a.priority === b.priority ? 0 : a.priority === 'high' ? -1 : 1));

  return {
    account: { email, role, plan: plan.plan, billingEnabled: plan.billingEnabled, usage: plan.usage, limits: plan.limits },
    resume: { exists: Boolean(stored), version: stored?.version ?? 0, updatedAt: stored?.updatedAt ?? null, checks: resumeChecks },
    savedAnswers: answers.length,
    applications: { total: applications.length, byStatus,
      recent: applications.slice(0, 10).map(({ id, jobTitle, companyName, status, updatedAt }) => ({ id, jobTitle, companyName, status, updatedAt })) },
    prefill: runs.map((run) => ({ id: run.id, sessionId: run.sessionId, status: run.status, mode: run.mode, submitted: run.submitted,
      site: hostOf(run.formUrl), updatedAt: run.updatedAt })),
    nextActions,
  };
}

function hostOf(value: string): string {
  try { return new URL(value).hostname; } catch { return ''; }
}

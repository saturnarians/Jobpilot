/**
 * Form-fill evaluation on live public postings (docs/features/fill-accuracy.md, `pnpm eval:forms`).
 *
 * Runs ordinary rehearsals with a made-up applicant against a list of real application forms, never submitting,
 * and produces a report a person can check field by field. Mark wrong fields in report.json ("wrong": [positions])
 * and run `pnpm eval:forms --score report.json` to get accuracy. Nothing is stored in the database.
 */
import { runPrefillRehearsal, resolvePrefillTarget, PREFILL_CONSENT_SCOPE, type BrowserSession, type FieldMapper, type PrefillAdapterId, type FieldReport } from './prefill-rehearsal.ts';
import { summarize, portalOf, siteOf, type AccuracyStats } from './fill-accuracy.ts';
import type { PlanFact } from './field-plan.ts';
import { AUTOPILOT_OFF } from './autopilot.ts';
import type { SavedAnswer } from '../../application-answers/src/answers.ts';
import type { AnswerDrafter } from './prefill-rehearsal.ts';

/** Clearly fake, so a report can show values safely and no real person is ever entered into a form. */
export const EVAL_PERSONA: PlanFact[] = [
  ['full name', 'Testa Evalworth'], ['first name', 'Testa'], ['last name', 'Evalworth'], ['email', 'testa.evalworth@example.com'],
  ['phone', '+234 800 000 0000'], ['city', 'Lagos'], ['location', 'Lagos, Lagos, NG'], ['country', 'Nigeria'],
  ['linkedin', 'https://www.linkedin.com/in/example-eval'], ['github', 'https://github.com/example-eval'], ['website', 'https://example.com'],
  ['current company', 'Example Labs'], ['current title', 'Software Engineer'],
].map(([key, value]) => ({ key, value, verified: true }));

/** What a user who saved answers to the usual questions would have: the same made-up person, so choices get tested too. */
export const EVAL_ANSWERS: SavedAnswer[] = ([
  ['WORK_AUTHORIZATION', 'Yes'], ['VISA_SPONSORSHIP', 'No'], ['SALARY', '50000'], ['NOTICE_PERIOD', '1 month'], ['RELOCATION', 'Yes'],
  ['EEO_GENDER', 'Decline to self-identify'], ['EEO_RACE_ETHNICITY', 'Decline to self-identify'], ['EEO_VETERAN', 'I am not a protected veteran'], ['EEO_DISABILITY', 'I do not want to answer'],
] as const).map(([category, answer]) => ({ question: null, category, answer }));

/**
 * Made-up career facts for `--drafts`: enough for "Why us?" / "Describe a project" answers, and clearly fake.
 * Only the drafter sees these; field filling still uses EVAL_PERSONA.
 */
export const EVAL_STORY: Array<{ id: string; key: string; value: string; verified: true }> = [
  ['story-1', 'headline', 'Backend engineer focused on payments and reliability'],
  ['story-2', 'years of experience', '6 years building backend services'],
  ['story-3', 'skills', 'TypeScript, Node.js, Postgres, Redis, queues, Docker'],
  ['story-4', 'recent project', 'Led a rewrite of a payout service at Example Labs that cut failed payouts by 40%'],
  ['story-5', 'motivation', 'Wants to work on products used daily by small businesses'],
].map(([id, key, value]) => ({ id, key, value, verified: true as const }));

export interface EvalCase { url: string; formUrl: string | null; adapter: string; site: string; status: string; reason: string;
  fields: Array<Pick<FieldReport, 'label' | 'kind' | 'required' | 'status' | 'filled' | 'verified' | 'locatedByAi' | 'reason' | 'value'> & { source: string | null; draftedByAi?: boolean }>;
  screenshot: string | null; wrong: number[] | null; durationMs: number;
  /** The button a submit would press; found, never pressed. */
  submitButton?: string;
  /** For stopped forms: what looked like a verification check (frame hosts, sizes, widget modes). */
  evidence?: string }
export interface EvalReport { startedAt: string; persona: string; ai: boolean; drafts?: boolean; cases: EvalCase[]; total: AccuracyStats; byPortal: Array<{ name: string } & AccuracyStats> }

export interface EvalDeps {
  openSession: () => Promise<BrowserSession>;
  enabledAdapters: Set<PrefillAdapterId>;
  isPublicUrl: (url: string) => Promise<boolean>;
  mapFields?: FieldMapper | null;
  /** `--drafts`: a drafter per posting (the site name stands in for the company). */
  draftAnswersFor?: ((url: string, site: string) => AnswerDrafter) | null;
  resumePath?: string;
  /** Saves a screenshot and returns its file name. */
  saveScreenshot?: (index: number, site: string, image: Uint8Array) => Promise<string>;
  delayMs?: number;
  log?: (line: string) => void;
  now?: () => Date;
}

/** One URL per line; blank lines and # comments ignored; duplicates dropped. */
export function parseUrlList(text: string): string[] {
  return [...new Set(text.split(/\r?\n/).map((line) => line.replace(/#.*/, '').trim()).filter(Boolean))].slice(0, 200);
}

export async function runEval(urls: string[], deps: EvalDeps): Promise<EvalReport> {
  const now = deps.now ?? (() => new Date());
  const cases: EvalCase[] = [];
  for (const [index, url] of urls.entries()) {
    if (index && deps.delayMs) await new Promise((resolve) => setTimeout(resolve, deps.delayMs)); // be gentle with employers' sites
    const started = Date.now();
    const target = resolvePrefillTarget(url, deps.enabledAdapters.has('generic-rehearsal'));
    // Read the challenge evidence just before the browser closes, for the report only.
    let evidence = '';
    let submitButton = '';
    const openSession = async () => {
      const session = await deps.openSession();
      // Wrap close in place: copying the session ({...session}) would drop methods of class-based sessions.
      const close = session.close.bind(session);
      session.close = async () => { submitButton = await session.submitButton?.().catch(() => '') ?? ''; if (session.challengeEvidence) evidence = await session.challengeEvidence().catch(() => ''); await close(); };
      return session;
    };
    const run = await runPrefillRehearsal({
      userId: 'eval', sessionId: 'eval', jobUrl: url, facts: EVAL_PERSONA, materials: { resumePath: deps.resumePath },
      consent: { userId: 'eval', sessionId: 'eval', scope: PREFILL_CONSENT_SCOPE, consentedAt: now().toISOString() },
      answers: EVAL_ANSWERS, flags: { ...AUTOPILOT_OFF, reuseAnswers: true, sensitiveDefaults: true },
      enabledAdapters: deps.enabledAdapters, isPublicUrl: deps.isPublicUrl, mapFields: deps.mapFields ?? undefined, mode: 'REHEARSAL',
      draftAnswers: deps.draftAnswersFor ? deps.draftAnswersFor(url, siteOf(url)) : undefined,
    }, openSession);
    const site = siteOf(run.formUrl ?? url);
    const screenshot = run.screenshot && deps.saveScreenshot ? await deps.saveScreenshot(index, site, run.screenshot) : null;
    cases.push({
      url, formUrl: run.formUrl, adapter: portalOf(run.adapterId ?? target?.adapterId ?? 'unsupported'), site, status: run.status, reason: run.reason,
      fields: run.fields.map((field) => ({ label: field.label, kind: field.kind, required: field.required, status: field.status, filled: field.filled,
        verified: field.verified, locatedByAi: field.locatedByAi, draftedByAi: field.draftedByAi, reason: field.reason, source: field.source ? ('key' in field.source ? field.source.key : 'name' in field.source ? field.source.name : field.source.type === 'AI_DRAFT' ? 'AI draft' : 'saved answer') : null,
        // Persona values are fake, so they are shown to make checking easy. File paths are shortened.
        value: field.action === 'UPLOAD' ? '(CV file)' : field.value })),
      screenshot, wrong: null, submitButton, durationMs: Date.now() - started, ...(run.status === 'BLOCKED' && evidence ? { evidence } : {}),
    });
    const left = run.fields.filter((field) => field.status === 'NEEDS_USER_INPUT' && !field.filled).map((field) => `${field.label.slice(0, 40) || '(no label)'} [${field.kind}]`);
    const unstuck = run.fields.filter((field) => field.filled && !field.verified).map((field) => `${field.label.slice(0, 40)} [${field.kind}]`);
    deps.log?.(`${index + 1}/${urls.length} ${site}: ${run.status} · ${run.fields.filter((field) => field.filled && field.verified).length}/${run.fields.length} filled · ${run.fields.length ? `submit button: ${submitButton || 'NOT FOUND'} · ` : ''}${run.reason}`
      + (unstuck.length ? ` · did not stick: ${unstuck.join(' | ')}` : '') + (left.length ? ` · left: ${left.slice(0, 10).join(' | ')}` : '')
      + (run.status === 'BLOCKED' && evidence ? ` · check: ${evidence}` : ''));
  }
  return score({ startedAt: now().toISOString(), persona: 'Testa Evalworth (synthetic)', ai: Boolean(deps.mapFields), drafts: Boolean(deps.draftAnswersFor), cases });
}

/** Recomputes the numbers, e.g. after a person filled in each case's "wrong" list. */
export function score(report: Omit<EvalReport, 'total' | 'byPortal'> & Partial<EvalReport>): EvalReport {
  const runs = report.cases.map((item) => ({ adapterId: item.adapter, formUrl: item.formUrl ?? item.url, status: item.status,
    fields: item.fields.map((field) => ({ ...field, source: null })) as never, wrong: item.wrong }));
  const portals = new Map<string, typeof runs>();
  for (const run of runs) portals.set(run.adapterId, [...(portals.get(run.adapterId) ?? []), run]);
  return { ...report, total: summarize(runs), byPortal: [...portals].map(([name, items]) => ({ name, ...summarize(items) })) } as EvalReport;
}

/**
 * A label JobPilot could not read: empty, or only the control's code name ("q_9", "input-12", "field[123]").
 * Such a field can never be matched to the applicant's details, so it points at a page-reading gap to fix.
 */
export function unreadableLabel(label: string): boolean {
  const text = label.trim();
  return !text || (!/\s/.test(text) && /[\d_\[]/.test(text));
}

export type PortalVerdict = { portal: string; verdict: 'PASS' | 'FAIL' | 'STOPPED' | 'NOT TESTED'; forms: number; why: string };

/**
 * One line per portal for the live check (`pnpm eval:forms --every-portal`). PASS: at least one form was reached,
 * its email field was filled and read back, and nothing filled failed to stick. STOPPED: every form stopped at a
 * verification check or sign-in, which JobPilot hands to the person by design. FAIL says what to fix.
 */
export function portalVerdicts(report: EvalReport, portals: readonly string[]): PortalVerdict[] {
  const names = [...new Set([...portals, ...report.cases.map((item) => item.adapter)])];
  return names.map((portal) => {
    const cases = report.cases.filter((item) => item.adapter === portal);
    if (!cases.length) return { portal, verdict: 'NOT TESTED', forms: 0, why: 'no collected posting on this portal: add one with --urls' };
    const reached = cases.filter((item) => item.fields.length > 0);
    if (!reached.length) {
      const stopped = cases.every((item) => item.status === 'BLOCKED' && /verification check|sign in/i.test(item.reason));
      return { portal, verdict: stopped ? 'STOPPED' : 'FAIL', forms: cases.length, why: cell(cases[0]!.reason) };
    }
    const problems = (item: EvalCase) => {
      const out: string[] = [];
      const email = item.fields.find((field) => /e-?mail/i.test(field.label) && field.kind !== 'checkbox' && field.kind !== 'radio');
      if (!email) out.push('no email field recognised');
      else if (!email.verified) out.push('email not filled');
      const unstuck = item.fields.filter((field) => field.filled && !field.verified).length;
      if (unstuck) out.push(`${unstuck} value(s) did not stick`);
      const unreadable = item.fields.filter((field) => unreadableLabel(field.label)).length;
      if (item.submitButton === '') out.push('submit button not found');
      if (unreadable) out.push(`${unreadable} field(s) without a readable label`);
      return out;
    };
    const passing = reached.find((item) => !problems(item).some((problem) => !problem.includes('readable label')));
    if (passing) {
      const notes = problems(passing);
      return { portal, verdict: 'PASS', forms: cases.length, why: notes.length ? `passes; ${notes.join(', ')}` : 'form reached, details filled and read back' };
    }
    return { portal, verdict: 'FAIL', forms: cases.length, why: problems(reached[0]!).join(', ') };
  });
}

export function verdictsMarkdown(verdicts: PortalVerdict[]): string {
  return ['## Portal check', '', '| Portal | Verdict | Forms | Why |', '|---|---|---|---|',
    ...verdicts.map((item) => `| ${item.portal} | ${item.verdict === 'PASS' ? 'PASS ✓' : item.verdict === 'FAIL' ? '**FAIL**' : item.verdict} | ${item.forms} | ${cell(item.why)} |`), ''].join('\n');
}

const pct = (value: number | null) => value === null ? '–' : `${Math.round(value * 100)}%`;
const cell = (value: string) => value.replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 80);

export function toMarkdown(report: EvalReport): string {
  const lines = [
    `# Form-fill evaluation — ${report.startedAt.slice(0, 16).replace('T', ' ')} UTC`,
    '',
    `Applicant: ${report.persona}. AI field mapping: ${report.ai ? 'on' : 'off'}. AI drafts: ${report.drafts ? `on (${report.cases.reduce((total, item) => total + item.fields.filter((field) => field.draftedByAi && field.filled).length, 0)} drafted)` : 'off'}. Nothing was submitted.`,
    ...(report.drafts ? ['', 'Drafts are marked **AI draft**. Mark one wrong if it states something the applicant\'s facts do not say, is generic filler, or does not answer the question.'] : []),
    '',
    `**${report.total.runs} forms** · filled ${pct(report.total.coverage)} of fields needing an answer · ${report.total.didNotStick} values did not stick · `
      + `${report.total.blocked} blocked · ${report.total.failed} failed · correct: ${report.total.reviewedRuns ? `${pct(report.total.accuracy)} over ${report.total.reviewedRuns} reviewed` : 'not reviewed yet'}`,
    '',
    '| Portal | Forms | Filled | Correct | Left for user | Blocked | Failed |', '|---|---|---|---|---|---|---|',
    ...report.byPortal.map((group) => `| ${group.name} | ${group.runs} | ${pct(group.coverage)} | ${pct(group.accuracy)} | ${group.leftForYou} | ${group.blocked} | ${group.failed} |`),
    '',
    'To score correctness: open each screenshot, put the positions (#) of wrongly filled fields in that case\'s `"wrong"` list in report.json (use `[]` when all are right), then run `pnpm eval:forms --score <report.json>`.',
  ];
  report.cases.forEach((item, index) => {
    lines.push('', `## ${index + 1}. ${item.site} (${item.adapter}) — ${item.status}`, '', `${item.url}`, '', `${item.reason}${item.screenshot ? ` · screenshot: ${item.screenshot}` : ''}`);
    if (item.evidence) lines.push('', `What looked like a check: \`${item.evidence.replace(/`/g, "'")}\``);
    if (!item.fields.length) return;
    lines.push('', '| # | Field | Result | From | Value |', '|---|---|---|---|---|');
    item.fields.forEach((field, position) => {
      const result = field.filled ? (field.verified ? 'filled ✓' : 'did not stick') : field.status.toLowerCase().replace(/_/g, ' ');
      lines.push(`| ${position} | ${cell(`${field.required ? '* ' : ''}${field.label || '(no label)'}`)} | ${result}${field.locatedByAi ? ' (AI)' : ''}${field.draftedByAi ? ' **AI draft**' : ''}${item.wrong?.includes(position) ? ' ✗ wrong' : ''} | ${cell(field.source ?? '')} | ${cell(field.value ?? '')} |`);
    });
  });
  return `${lines.join('\n')}\n`;
}

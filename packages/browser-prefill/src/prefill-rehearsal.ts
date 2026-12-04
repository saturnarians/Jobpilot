/**
 * Server-side prefill rehearsal for APPROVAL_REQUIRED mode (ADR-0001, IA-4).
 *
 * A rehearsal opens the employer's public application form in a server-controlled browser, fills
 * what the candidate's confirmed facts and approved materials support, reads every value back, and
 * returns a field-by-field report and screenshot for review. In the default REHEARSAL mode it never
 * submits. SUBMIT mode exists behind the autopilot flags (all off) and only uses the optional submit()
 * port operation after every gate in maybeSubmit() passes.
 */
import { planFields, type FormField, type PlanFact, type PlanMaterials, type PlannedField } from './field-plan.ts';
import { AUTOPILOT_OFF, type AutopilotFlags, type SavedAnswer } from './autopilot.ts';

// ---------------------------------------------------------------------------------------------------
// Supported portals. Exact hosts only, matching the extension's opt-in ATS host permissions.

export type PrefillAdapterId = 'greenhouse-rehearsal' | 'lever-rehearsal';
const ATS_HOSTS: Record<PrefillAdapterId, readonly string[]> = {
  'greenhouse-rehearsal': ['boards.greenhouse.io', 'job-boards.greenhouse.io'],
  'lever-rehearsal': ['jobs.lever.co'],
};

export interface AtsTarget { adapterId: PrefillAdapterId; formUrl: string }

/** Recognizes a public Greenhouse or Lever posting and returns the URL of its application form. */
export function resolveAtsTarget(rawUrl: string): AtsTarget | null {
  let url: URL;
  try { url = new URL(rawUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const adapterId = (Object.keys(ATS_HOSTS) as PrefillAdapterId[]).find((id) => ATS_HOSTS[id].includes(url.hostname));
  if (!adapterId) return null;
  url.hash = '';
  if (adapterId === 'lever-rehearsal') {
    // jobs.lever.co/<company>/<posting-id>[/apply]: the form lives on /apply.
    const match = url.pathname.match(/^\/([A-Za-z0-9_.-]+)\/([0-9a-f-]{36})(?:\/apply)?\/?$/i);
    if (!match) return null;
    url.pathname = `/${match[1]}/${match[2]}/apply`;
    url.search = '';
  } else if (!/^\/[A-Za-z0-9_.-]+\/jobs\/\d+\/?$/.test(url.pathname)) {
    // Greenhouse: <host>/<board>/jobs/<id>; the form is on the posting page itself.
    return null;
  }
  return { adapterId, formUrl: url.toString() };
}

/** Rehearsals are off unless the operator lists each adapter (fail closed). */
export function enabledPrefillAdapters(env: Record<string, string | undefined> = process.env): Set<PrefillAdapterId> {
  const listed = (env.JOBPILOT_PREFILL_ADAPTERS ?? '').split(',').map((item) => item.trim());
  return new Set((Object.keys(ATS_HOSTS) as PrefillAdapterId[]).filter((id) => listed.includes(id)));
}

// ---------------------------------------------------------------------------------------------------
// Consent: separate from drafting consent and from submission consent.

export const PREFILL_CONSENT_SCOPE = 'PREFILL_REHEARSAL_NO_SUBMIT';
export interface PrefillConsent { userId: string; sessionId: string; scope: typeof PREFILL_CONSENT_SCOPE; consentedAt: string }

export const SUBMIT_CONSENT_SCOPE = 'SUBMIT_APPLICATION';
export interface SubmitConsent { userId: string; sessionId: string; scope: typeof SUBMIT_CONSENT_SCOPE; consentedAt: string }
export function validateSubmitConsent(consent: SubmitConsent | null | undefined, userId: string, sessionId: string, now = Date.now()): boolean {
  if (!consent || consent.userId !== userId || consent.sessionId !== sessionId || consent.scope !== SUBMIT_CONSENT_SCOPE) return false;
  const time = Date.parse(consent.consentedAt);
  return Number.isFinite(time) && time <= now && now - time < 30 * 60_000;
}

export function validatePrefillConsent(consent: PrefillConsent | null | undefined, userId: string, sessionId: string, now = Date.now()): boolean {
  if (!consent || consent.userId !== userId || consent.sessionId !== sessionId || consent.scope !== PREFILL_CONSENT_SCOPE) return false;
  const time = Date.parse(consent.consentedAt);
  return Number.isFinite(time) && time <= now && now - time < 30 * 60_000;
}

// ---------------------------------------------------------------------------------------------------
// Port implemented by the Stagehand adapter (and by fakes in tests).

export type ChallengeState = 'NONE' | 'VISIBLE_CHALLENGE' | 'LOGIN_REQUIRED';

export interface BrowserSession {
  open(url: string): Promise<{ finalUrl: string }>;
  detectChallenge(): Promise<ChallengeState>;
  listFields(): Promise<FormField[]>;
  fill(ref: string, value: string): Promise<void>;
  selectOption(ref: string, value: string): Promise<void>;
  upload(ref: string, path: string): Promise<void>;
  readValue(ref: string): Promise<string>;
  /**
   * Optional AI fallback: find the form field that asks for `description` (a fact key, never a value).
   * Returns a ref from listFields(), or null.
   */
  locateField?(description: string): Promise<string | null>;
  /**
   * Optional and only provided when the operator enabled autopilot submit. Clicks the form's single
   * submit button and returns what the page showed afterwards. Never called in REHEARSAL mode.
   */
  submit?(): Promise<SubmitEvidence>;
  /** Optional (autopilot atsLogin): types a stored login into the page's sign-in form. Never involves a model. */
  login?(username: string, password: string): Promise<void>;
  screenshot(): Promise<Uint8Array>;
  close(): Promise<void>;
}
export interface SubmitEvidence { finalUrl: string; pageText: string }

// A confirmation page, not a button click, is the only proof of submission (docs/automation-safety.md §7).
const CONFIRMATION_TEXT = /thank(s| you) for (applying|your application|your interest|submitting)|application (was |has been )?(successfully )?(submitted|received|sent)|we('ve| have) received your application/i;
export function classifySubmission(evidence: SubmitEvidence, formUrl: string): 'CONFIRMED' | 'UNKNOWN' {
  if (CONFIRMATION_TEXT.test(evidence.pageText.slice(0, 20_000))) return 'CONFIRMED';
  try {
    const after = new URL(evidence.finalUrl);
    if (after.href !== new URL(formUrl).href && /\/(thanks|thank-you|confirmation|submitted)(\/|$)/i.test(after.pathname)) return 'CONFIRMED';
  } catch { /* fall through */ }
  return 'UNKNOWN';
}

// ---------------------------------------------------------------------------------------------------
// Use case.

export type RehearsalStatus = 'READY_FOR_REVIEW' | 'NEEDS_USER_INPUT' | 'BLOCKED' | 'FAILED' | 'SUBMITTED' | 'SUBMISSION_UNKNOWN';
export interface FieldReport extends PlannedField { filled: boolean; verified: boolean; locatedByAi: boolean }
export interface RehearsalResult {
  status: RehearsalStatus;
  adapterId: PrefillAdapterId | null;
  formUrl: string | null;
  reason: string;
  fields: FieldReport[];
  screenshot: Uint8Array | null;
  /** True only for SUBMITTED (a confirmation page was seen). SUBMISSION_UNKNOWN stays false but must never be retried. */
  submitted: boolean;
}

export interface RehearsalInput {
  userId: string;
  sessionId: string;
  jobUrl: string;
  consent: PrefillConsent | null;
  facts: PlanFact[];
  materials?: PlanMaterials;
  enabledAdapters: Set<PrefillAdapterId>;
  /** Max AI field lookups per run; 0 disables the AI fallback. */
  aiLookupLimit?: number;
  /** Autopilot (all off unless passed). */
  flags?: AutopilotFlags;
  answers?: SavedAnswer[];
  mode?: 'REHEARSAL' | 'SUBMIT';
  submitConsent?: SubmitConsent | null;
  /** Stored login lookup by host (autopilot atsLogin). */
  loginFor?: (host: string) => Promise<{ username: string; password: string } | null>;
  /**
   * Dev only: with a visible browser, wait this long for the user to solve a verification check
   * themselves, then continue. 0 (default) hands over immediately. JobPilot never solves checks.
   */
  humanChallengeWaitMs?: number;
}

/** Waits for a person to clear a visible check in a headful browser. Nothing here interacts with the check. */
async function waitForHuman(session: BrowserSession, waitMs: number): Promise<ChallengeState> {
  const deadline = Date.now() + Math.min(waitMs, 10 * 60_000);
  let state = await session.detectChallenge();
  while (state === 'VISIBLE_CHALLENGE' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    state = await session.detectChallenge();
  }
  return state;
}

const result = (status: RehearsalStatus, reason: string, extra: Partial<RehearsalResult> = {}): RehearsalResult =>
  ({ status, reason, adapterId: null, formUrl: null, fields: [], screenshot: null, submitted: false, ...extra });

export async function runPrefillRehearsal(input: RehearsalInput, openSession: () => Promise<BrowserSession>): Promise<RehearsalResult> {
  if (!validatePrefillConsent(input.consent, input.userId, input.sessionId)) return result('BLOCKED', 'Prefill needs your consent for this job (valid for 30 minutes).');
  const target = resolveAtsTarget(input.jobUrl);
  if (!target) return result('BLOCKED', 'Prefill only supports public Greenhouse and Lever application forms.');
  if (!input.enabledAdapters.has(target.adapterId)) return result('BLOCKED', 'Prefill is not enabled for this portal.', { adapterId: target.adapterId, formUrl: target.formUrl });

  const session = await openSession();
  try {
    const { finalUrl } = await session.open(target.formUrl);
    // A redirect off the portal (login wall, another site) is not a form we support.
    const landed = resolveAtsTarget(finalUrl);
    if (!landed || landed.adapterId !== target.adapterId) return result('BLOCKED', 'The form moved to a page JobPilot does not support. Open it yourself.', { adapterId: target.adapterId, formUrl: target.formUrl });

    let challenge = await session.detectChallenge();
    if (challenge === 'VISIBLE_CHALLENGE' && input.humanChallengeWaitMs) challenge = await waitForHuman(session, input.humanChallengeWaitMs);
    if (challenge === 'LOGIN_REQUIRED' && (input.flags ?? AUTOPILOT_OFF).atsLogin && session.login && input.loginFor) {
      const login = await input.loginFor(new URL(finalUrl).hostname);
      if (login) {
        try { await session.login(login.username, login.password); } catch { /* reported below as still signed out */ }
        challenge = await session.detectChallenge();
        if (challenge === 'LOGIN_REQUIRED') return result('BLOCKED', 'Your stored login did not work for this portal. Sign in yourself and update it.', { adapterId: target.adapterId, formUrl: target.formUrl });
      }
    }
    if (challenge !== 'NONE') {
      // Never solve or bypass: hand over to the candidate.
      return result('BLOCKED', challenge === 'LOGIN_REQUIRED' ? 'The portal asks you to sign in. Continue yourself.' : 'The portal shows a verification check. Continue yourself.',
        { adapterId: target.adapterId, formUrl: target.formUrl, screenshot: await session.screenshot() });
    }

    const fields = await session.listFields();
    if (!fields.length) return result('FAILED', 'No application form was found on the page.', { adapterId: target.adapterId, formUrl: target.formUrl, screenshot: await session.screenshot() });

    const flags = input.flags ?? AUTOPILOT_OFF;
    const plan = planFields(fields, input.facts, input.materials, { answers: input.answers, flags });
    const locatedByAi = await placeWithAi(session, fields, plan, input);
    const reports: FieldReport[] = [];
    for (const field of plan) {
      const report: FieldReport = { ...field, filled: false, verified: false, locatedByAi: locatedByAi.has(field.ref) };
      if (field.status === 'PLANNED' && field.value !== undefined) {
        try {
          if (field.action === 'FILL') await session.fill(field.ref, field.value);
          else if (field.action === 'SELECT') await session.selectOption(field.ref, field.value);
          else if (field.action === 'UPLOAD') await session.upload(field.ref, field.value);
          report.filled = true;
          // Read back: a site script can reformat or clear a value, and a click is not proof of anything.
          const actual = await session.readValue(field.ref);
          report.verified = field.action === 'UPLOAD' ? actual.length > 0 : actual.trim() === field.value.trim();
          if (!report.verified) { report.status = 'NEEDS_USER_INPUT'; report.reason = 'The value did not stick; check this field yourself.'; }
        } catch {
          report.status = 'NEEDS_USER_INPUT'; report.reason = 'Could not fill this field; fill it yourself.';
        }
      }
      reports.push(report);
    }
    if (input.mode === 'SUBMIT') {
      const submitted = await maybeSubmit(session, input, flags, target, reports);
      if (submitted) return submitted;
    }
    const screenshot = await session.screenshot();
    const open = reports.filter((item) => item.status === 'NEEDS_USER_INPUT' && item.required).length;
    return result(open ? 'NEEDS_USER_INPUT' : 'READY_FOR_REVIEW',
      open ? `${open} required field(s) need your answer before you submit.` : 'Filled. Review every field, then submit on the employer site yourself.',
      { adapterId: target.adapterId, formUrl: target.formUrl, fields: reports, screenshot });
  } catch {
    return result('FAILED', 'The rehearsal could not finish. Nothing was submitted.', { adapterId: target.adapterId, formUrl: target.formUrl });
  } finally {
    await session.close().catch(() => undefined);
  }
}

/**
 * Autopilot submit. Returns null (leave the run as a rehearsal) unless every gate passes.
 * Once the click is attempted, any failure is SUBMISSION_UNKNOWN: the form may have been sent.
 */
async function maybeSubmit(session: BrowserSession, input: RehearsalInput, flags: AutopilotFlags, target: AtsTarget, reports: FieldReport[]): Promise<RehearsalResult | null> {
  const base = { adapterId: target.adapterId, formUrl: target.formUrl, fields: reports };
  const notSubmitted = (reason: string) => result('NEEDS_USER_INPUT', `Not submitted: ${reason}`, base);
  if (!flags.submit || !flags.submitAdapters.has(target.adapterId) || !session.submit) return notSubmitted('automatic submission is turned off.');
  if (!validateSubmitConsent(input.submitConsent, input.userId, input.sessionId)) return notSubmitted('submission needs your consent for this job (valid for 30 minutes).');
  const pending = reports.filter((item) => item.status === 'NEEDS_USER_INPUT' || (item.required && !item.verified && item.status !== 'ALREADY_FILLED'));
  if (pending.length) return notSubmitted(`${pending.length} field(s) still need your answer.`);
  let challenge = await session.detectChallenge();
  if (challenge === 'VISIBLE_CHALLENGE' && input.humanChallengeWaitMs) challenge = await waitForHuman(session, input.humanChallengeWaitMs);
  if (challenge !== 'NONE') return result('BLOCKED', 'Not submitted: the portal shows a verification check. Continue yourself.', { ...base, screenshot: await session.screenshot() });

  let evidence: SubmitEvidence;
  try {
    evidence = await session.submit();
  } catch (error) {
    // The adapter signals "never clicked" explicitly; anything else may have sent the form.
    if (error instanceof Error && error.name === 'SubmitNotAttemptedError') return notSubmitted(error.message);
    return result('SUBMISSION_UNKNOWN', `Submission not yet confirmed. Check your email or the portal; if there is no confirmation, submit it yourself at ${target.formUrl}`,
      { ...base, screenshot: await session.screenshot().catch(() => null) });
  }
  const screenshot = await session.screenshot().catch(() => null);
  return classifySubmission(evidence, target.formUrl) === 'CONFIRMED'
    ? result('SUBMITTED', 'Submitted. The portal showed a confirmation page.', { ...base, screenshot, submitted: true })
    : result('SUBMISSION_UNKNOWN', `Submission not yet confirmed: no confirmation page appeared. Check your email or the portal; if there is no confirmation, submit it yourself at ${target.formUrl}`, { ...base, screenshot });
}

/**
 * For confirmed facts the label rules could not place, ask the AI locator where they go.
 * Only the fact key is sent, never the value. A result is used only if it points at an empty,
 * non-sensitive text field that the plan left unmatched, and it then goes through the same checks.
 */
async function placeWithAi(session: BrowserSession, fields: FormField[], plan: PlannedField[], input: RehearsalInput): Promise<Set<string>> {
  const located = new Set<string>();
  const limit = Math.max(0, Math.min(input.aiLookupLimit ?? 0, 10));
  if (!session.locateField || !limit) return located;
  const usedKeys = new Set(plan.flatMap((field) => field.source?.type === 'FACT' ? [field.source.key] : []));
  const candidates = input.facts.filter((fact) => fact.verified && fact.value.trim() && !usedKeys.has(fact.key)).slice(0, limit);
  for (const fact of candidates) {
    const ref = await session.locateField(fact.key).catch(() => null);
    const index = plan.findIndex((field) => field.ref === ref);
    const field = fields[index];
    const planned = plan[index];
    if (!field || !planned || located.has(field.ref)) continue;
    const unmatched = (planned.status === 'SKIPPED' || planned.status === 'NEEDS_USER_INPUT') && !planned.source && planned.reason.includes('None of your facts');
    if (!unmatched || !['text', 'email', 'tel', 'url', 'textarea'].includes(field.kind)) continue;
    plan[index] = { ...planned, status: 'PLANNED', action: 'FILL', value: fact.value, source: { type: 'FACT', key: fact.key }, reason: `From your fact "${fact.key}" (field found by AI; check it).` };
    located.add(field.ref);
  }
  return located;
}

/** Report without values: safe for logs and audit events (docs/automation-safety.md §8). */
export function summarizeForAudit(run: RehearsalResult) {
  return {
    status: run.status, adapterId: run.adapterId, submitted: run.submitted,
    fields: run.fields.map((field) => ({ kind: field.kind, required: field.required, status: field.status, filled: field.filled, verified: field.verified, source: field.source ?? null, locatedByAi: field.locatedByAi })),
  };
}

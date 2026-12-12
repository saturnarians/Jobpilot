/**
 * Server-side prefill rehearsal for APPROVAL_REQUIRED mode (ADR-0001, IA-4).
 *
 * A rehearsal opens the employer's public application form in a server-controlled browser, fills
 * what the candidate's confirmed facts and approved materials support, reads every value back, and
 * returns a field-by-field report and screenshot for review. In the default REHEARSAL mode it never
 * submits. SUBMIT mode exists behind the autopilot flags (all off) and only uses the optional submit()
 * port operation after every gate in maybeSubmit() passes.
 */
import { createHash } from 'node:crypto';
import { planFields, type FormField, type PlanFact, type PlanMaterials, type PlannedField } from './field-plan.ts';
import { SENSITIVE_QUESTION } from '../../matching/src/matching.ts';
import { ATS_PORTALS, NAMED_PORTALS, portalForHost, type AtsAdapterId } from './ats-portals.ts';
import { AUTOPILOT_OFF, type AutopilotFlags } from './autopilot.ts';
import type { SavedAnswer } from '../../application-answers/src/answers.ts';

// ---------------------------------------------------------------------------------------------------
// Supported portals (ats-portals.ts). `generic-rehearsal` is any other public HTTPS form
// (docs/features/ai-form-fill.md); off unless the operator lists it.

export type PrefillAdapterId = AtsAdapterId | 'generic-rehearsal';
export const PREFILL_ADAPTERS: readonly PrefillAdapterId[] = [...ATS_PORTALS.map((portal) => portal.id), 'generic-rehearsal'];
export { NAMED_PORTALS };

/**
 * Never filled by the generic adapter: sites whose terms forbid automation (LinkedIn, Indeed, Glassdoor) and
 * portals that need the user's own sign-in (Workday, iCIMS, Taleo, SuccessFactors: the extension fills those in the
 * user's own Chrome).
 */
const GENERIC_BLOCKED = /(^|\.)(linkedin\.com|indeed\.com|glassdoor\.[a-z.]+|myworkdayjobs\.com|myworkday\.com|workday\.com|icims\.com|taleo\.net|successfactors\.(com|eu)|ziprecruiter\.com|monster\.com|accounts\.google\.com|facebook\.com)$/i;

export interface AtsTarget { adapterId: PrefillAdapterId; formUrl: string }

/** Recognizes a public posting on a portal from ats-portals.ts and returns the URL of its application form. */
export function resolveAtsTarget(rawUrl: string): AtsTarget | null {
  let url: URL;
  try { url = new URL(rawUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const portal = portalForHost(url.hostname);
  if (!portal) return null;
  const form = portal.form(url.pathname, url);
  if (!form) return null;
  const target = new URL(`https://${url.hostname.toLowerCase()}`);
  target.pathname = form.path;
  for (const [key, value] of Object.entries(form.query ?? {})) target.searchParams.set(key, value);
  return { adapterId: portal.id, formUrl: target.toString() };
}

/**
 * The portal adapter for a URL, falling back to the generic adapter for other public HTTPS pages when
 * `allowGeneric`. Known portals always use their own adapter. Public-address checks happen at run time.
 */
export function resolvePrefillTarget(rawUrl: string, allowGeneric: boolean): AtsTarget | null {
  const known = resolveAtsTarget(rawUrl);
  if (known || !allowGeneric) return known;
  let url: URL;
  try { url = new URL(rawUrl); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || GENERIC_BLOCKED.test(url.hostname)) return null;
  // A known portal host with an unrecognised path is not handed to the generic adapter.
  if (portalForHost(url.hostname)) return null;
  url.hash = '';
  return { adapterId: 'generic-rehearsal', formUrl: url.toString() };
}

/** Rehearsals are off unless the operator lists each adapter (fail closed). */
export function enabledPrefillAdapters(env: Record<string, string | undefined> = process.env): Set<PrefillAdapterId> {
  const listed = (env.JOBPILOT_PREFILL_ADAPTERS ?? '').split(',').map((item) => item.trim());
  return new Set(PREFILL_ADAPTERS.filter((id) => listed.includes(id)));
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
  submit?(options?: { strict?: boolean }): Promise<SubmitEvidence>;
  /** Evaluation only: a short description of what looked like a verification check (never used to decide anything). */
  challengeEvidence?(): Promise<string>;
  /** The page's current URL; a script can navigate away after open(). Used to re-check the generic adapter. */
  currentUrl?(): Promise<string>;
  screenshot(): Promise<Uint8Array>;
  close(): Promise<void>;
}
export interface SubmitEvidence {
  finalUrl: string; pageText: string;
  /** The page's text just before the click, so wording that was already there does not count as a confirmation. */
  pageTextBefore?: string;
}

// A confirmation page, not a button click, is the only proof of submission (docs/automation-safety.md §7).
const CONFIRMATION_TEXT = /thank(s| you) for (applying|your application|your interest|submitting)|application (was |has been )?(successfully )?(submitted|received|sent)|we('ve| have) received your application/i;
const CONFIRMATION_PATH = /\/(thanks|thank-you|thankyou|thank_you|confirmation|submitted|success)(\/|$)/i;
/**
 * CONFIRMED only on a confirmation signal that appeared because of the submit: confirmation wording that was not on
 * the page before the click (many postings already say "thank you for your interest"), a confirmation path the page
 * moved to, or the portal's own signal from ats-portals.ts. Anything else is UNKNOWN and is never retried.
 */
export function classifySubmission(evidence: SubmitEvidence, formUrl: string): 'CONFIRMED' | 'UNKNOWN' {
  const text = evidence.pageText.slice(0, 20_000);
  const newWording = (pattern: RegExp) => pattern.test(text) && !(evidence.pageTextBefore !== undefined && pattern.test(evidence.pageTextBefore.slice(0, 20_000)));
  let portal: ReturnType<typeof portalForHost> = null;
  try { portal = portalForHost(new URL(formUrl).hostname); } catch { /* not a URL */ }
  if (newWording(CONFIRMATION_TEXT) || (portal?.confirmation?.text && newWording(portal.confirmation.text))) return 'CONFIRMED';
  try {
    const after = new URL(evidence.finalUrl);
    const moved = after.href !== new URL(formUrl).href;
    if (moved && (CONFIRMATION_PATH.test(after.pathname) || portal?.confirmation?.path?.test(after.pathname))) return 'CONFIRMED';
  } catch { /* fall through */ }
  return 'UNKNOWN';
}

// ---------------------------------------------------------------------------------------------------
// Use case.

export type RehearsalStatus = 'READY_FOR_REVIEW' | 'NEEDS_USER_INPUT' | 'BLOCKED' | 'FAILED' | 'SUBMITTED' | 'SUBMISSION_UNKNOWN';
export interface FieldReport extends PlannedField {
  filled: boolean; verified: boolean; locatedByAi: boolean;
  /** The value is an AI-written answer. It is never auto-submitted: the candidate reads and keeps or edits it. */
  draftedByAi: boolean;
}
export interface RehearsalResult {
  status: RehearsalStatus;
  adapterId: PrefillAdapterId | null;
  formUrl: string | null;
  reason: string;
  fields: FieldReport[];
  screenshot: Uint8Array | null;
  /** True only for SUBMITTED (a confirmation page was seen). SUBMISSION_UNKNOWN stays false but must never be retried. */
  submitted: boolean;
  /**
   * What this run filled, as a hash (planFingerprint). Null when no form was filled. A reviewed run's fingerprint is
   * what the user approved; an approved submit run clicks only if its own fill has the same fingerprint.
   */
  planFingerprint: string | null;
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
  /**
   * Set when this SUBMIT run comes from a reviewed rehearsal (approved submit, ADR-0003): the fingerprint of the fill the
   * user looked at. The run submits only if it fills exactly the same fields with exactly the same values.
   */
  approvedFingerprint?: string | null;
  /**
   * Dev only: with a visible browser, wait this long for the user to solve a verification check
   * themselves, then continue. 0 (default) hands over immediately. JobPilot never solves checks.
   */
  humanChallengeWaitMs?: number;
  /**
   * Required for the generic adapter: true only for an HTTPS URL whose host resolves to public addresses.
   * Checked before opening, after redirects, and before the screenshot, so a page cannot steer the browser
   * to an internal address and have it photographed.
   */
  isPublicUrl?: (url: string) => Promise<boolean>;
  /** Optional AI mapping for fields the rules could not place (ai-field-map.ts). Receives labels and fact keys only. */
  mapFields?: FieldMapper;
  /**
   * Optional: drafts answers to open-ended questions ("Why do you want to join us?") that no fact, saved answer or
   * approved material covers. Grounded in the candidate's confirmed facts; see draftOpenQuestions().
   */
  draftAnswers?: AnswerDrafter;
}

/**
 * Given open-ended questions (page text), return grounded drafts. `index` points into `questions`; `factKeys` names the
 * facts each answer rests on. Questions it cannot answer from the facts are left out, never guessed.
 */
export type AnswerDrafter = (questions: string[]) => Promise<Array<{ index: number; text: string; factKeys: string[] }>>;

/** Given form fields (page data) and the names of the user's facts, suggest which fact belongs in which field. */
export type FieldMapper = (fields: Array<{ index: number; label: string; kind: string; options?: string[] }>, factKeys: string[]) => Promise<Array<{ index: number; key: string }>>;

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
  ({ status, reason, adapterId: null, formUrl: null, fields: [], screenshot: null, submitted: false, planFingerprint: null, ...extra });

/**
 * A hash of what a fill put in the form: every field's label, kind, action, status and source, plus a hash of its value.
 * Values themselves are never part of the output. Two fills of the same form with the same facts give the same
 * fingerprint; a changed form, a changed fact or an extra field gives a different one.
 */
export function planFingerprint(reports: ReadonlyArray<FieldReport>): string {
  const valueHash = (value: string | undefined) => value === undefined ? '' : createHash('sha256').update(value.trim()).digest('base64url');
  // An upload's value is a per-run temporary path; the file name (the user's CV document) is what stays the same.
  const comparable = (field: FieldReport) => field.action === 'UPLOAD' ? field.value?.split(/[\\/]/).pop() : field.value;
  const entries = reports.map((field) => [field.label.trim(), field.kind, field.required, field.action ?? '', field.status,
    field.source ? JSON.stringify(field.source) : '', field.filled, field.verified, field.filled ? valueHash(comparable(field)) : '']);
  return 'v1:' + createHash('sha256').update(JSON.stringify(entries)).digest('base64url');
}

export async function runPrefillRehearsal(input: RehearsalInput, openSession: () => Promise<BrowserSession>): Promise<RehearsalResult> {
  if (!validatePrefillConsent(input.consent, input.userId, input.sessionId)) return result('BLOCKED', 'Prefill needs your consent for this job (valid for 30 minutes).');
  const allowGeneric = input.enabledAdapters.has('generic-rehearsal');
  const target = resolvePrefillTarget(input.jobUrl, allowGeneric);
  if (!target) return result('BLOCKED', allowGeneric ? 'This page cannot be filled automatically. Open it yourself.' : `Prefill only supports public ${NAMED_PORTALS} application forms.`);
  if (!input.enabledAdapters.has(target.adapterId)) return result('BLOCKED', 'Prefill is not enabled for this portal.', { adapterId: target.adapterId, formUrl: target.formUrl });
  const generic = target.adapterId === 'generic-rehearsal';
  const isPublic = async (url: string) => Boolean(input.isPublicUrl && await input.isPublicUrl(url).catch(() => false));
  const offSite = () => result('BLOCKED', 'The page moved somewhere JobPilot will not fill. Open it yourself.', { adapterId: target.adapterId, formUrl: target.formUrl });
  if (generic && !await isPublic(target.formUrl)) return offSite();

  const session = await openSession();
  try {
    const { finalUrl } = await session.open(target.formUrl);
    // A redirect off the portal (login wall, another site) is not a form we support.
    const landed = resolvePrefillTarget(finalUrl, allowGeneric);
    if (!landed || landed.adapterId !== target.adapterId || (generic && !await isPublic(finalUrl))) return offSite();
    const stillSafe = async () => !generic || !session.currentUrl || await isPublic(await session.currentUrl());

    let challenge = await session.detectChallenge();
    if (challenge === 'VISIBLE_CHALLENGE' && input.humanChallengeWaitMs) challenge = await waitForHuman(session, input.humanChallengeWaitMs);
    if (challenge !== 'NONE') {
      // Never solve or bypass: hand over to the candidate.
      // JobPilot never holds external logins: sign-in portals are filled by the extension in the user's own Chrome.
      return result('BLOCKED', challenge === 'LOGIN_REQUIRED' ? 'The portal asks you to sign in. Sign in in your own Chrome and use the JobPilot extension to fill it.' : 'The portal shows a verification check. Continue yourself.',
        { adapterId: target.adapterId, formUrl: target.formUrl, screenshot: await stillSafe() ? await session.screenshot() : null });
    }

    const fields = await session.listFields();
    if (!fields.length) return result('FAILED', generic ? 'No application form was found on this page. If the form opens after an Apply button, paste the form\'s own link.' : 'No application form was found on the page.',
      { adapterId: target.adapterId, formUrl: target.formUrl, screenshot: await stillSafe() ? await session.screenshot() : null });

    const flags = input.flags ?? AUTOPILOT_OFF;
    const plan = planFields(fields, input.facts, input.materials, { answers: input.answers, flags });
    const locatedByAi = await placeWithAi(session, fields, plan, input);
    for (const ref of await mapWithAi(fields, plan, input)) locatedByAi.add(ref);
    // Last, so facts and saved answers always win over a generated answer.
    const drafted = await draftOpenQuestions(fields, plan, input);
    const reports: FieldReport[] = [];
    for (const field of plan) {
      const report: FieldReport = { ...field, filled: false, verified: false, locatedByAi: locatedByAi.has(field.ref), draftedByAi: drafted.has(field.ref) };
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
    const fingerprint = planFingerprint(reports);
    if (input.mode === 'SUBMIT') {
      const submitted = await maybeSubmit(session, input, flags, target, reports, fingerprint);
      if (submitted) return { ...submitted, planFingerprint: fingerprint };
    }
    // A page that navigated somewhere internal after we filled it is not photographed.
    if (!await stillSafe()) return offSite();
    const screenshot = await session.screenshot();
    const open = reports.filter((item) => item.status === 'NEEDS_USER_INPUT' && item.required).length;
    const draftedCount = reports.filter((item) => item.draftedByAi && item.filled).length;
    const draftNote = draftedCount ? ` ${draftedCount} answer(s) were drafted by AI from your facts: read and edit them before you submit.` : '';
    return result(open ? 'NEEDS_USER_INPUT' : 'READY_FOR_REVIEW',
      (open ? `${open} required field(s) need your answer before you submit.` : 'Filled. Review every field, then submit on the employer site yourself.') + draftNote,
      { adapterId: target.adapterId, formUrl: target.formUrl, fields: reports, screenshot, planFingerprint: fingerprint });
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
async function maybeSubmit(session: BrowserSession, input: RehearsalInput, flags: AutopilotFlags, target: AtsTarget, reports: FieldReport[],
  fingerprint: string): Promise<RehearsalResult | null> {
  const base = { adapterId: target.adapterId, formUrl: target.formUrl, fields: reports };
  const notSubmitted = (reason: string) => result('NEEDS_USER_INPUT', `Not submitted: ${reason}`, base);
  const generic = target.adapterId === 'generic-rehearsal';
  // Sites without their own adapter: only a submit the user approved after reviewing this exact fill, never autopilot.
  if (generic && !input.approvedFingerprint) return notSubmitted('automatic submission is never used on sites JobPilot does not recognise.');
  if (!flags.submit || !flags.submitAdapters.has(target.adapterId) || !session.submit) return notSubmitted('automatic submission is turned off.');
  if (!validateSubmitConsent(input.submitConsent, input.userId, input.sessionId)) return notSubmitted('submission needs your consent for this job (valid for 30 minutes).');
  // AI-drafted answers are never sent without the candidate reading them, whatever the autopilot flags say.
  if (reports.some((item) => item.draftedByAi && item.filled)) return notSubmitted('some answers were drafted by AI and need your review.');
  const pending = reports.filter((item) => item.status === 'NEEDS_USER_INPUT' || (item.required && !item.verified && item.status !== 'ALREADY_FILLED'));
  if (pending.length) return notSubmitted(`${pending.length} field(s) still need your answer.`);
  // Approved submit: only what the user looked at is sent. Any difference (the employer edited the form, a fact or
  // file changed, a field filled differently) stops before the click and asks for a fresh review.
  if (input.approvedFingerprint !== undefined && input.approvedFingerprint !== null && input.approvedFingerprint !== fingerprint) {
    return notSubmitted('the form or your details changed since you reviewed it. Review the new fill, then approve again.');
  }
  let challenge = await session.detectChallenge();
  if (challenge === 'VISIBLE_CHALLENGE' && input.humanChallengeWaitMs) challenge = await waitForHuman(session, input.humanChallengeWaitMs);
  if (challenge !== 'NONE') return result('BLOCKED', 'Not submitted: the portal shows a verification check. Continue yourself.', { ...base, screenshot: await session.screenshot() });

  // The page must still be the public form (a script could have moved it somewhere internal).
  if (generic && !(session.currentUrl && input.isPublicUrl && await input.isPublicUrl(await session.currentUrl()).catch(() => false))) {
    return notSubmitted('the page moved somewhere JobPilot will not submit.');
  }

  let evidence: SubmitEvidence;
  try {
    // Unknown sites get the strict button rules: single-page form, one clearly labelled submit button, no sign-in.
    evidence = await session.submit(generic ? { strict: true } : undefined);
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

const AI_FILLABLE = new Set(['text', 'email', 'tel', 'url', 'textarea', 'select', 'number']);
const MAX_AI_FIELDS = 60;

/**
 * One model call for every field the rules left without a fact. The model sees field labels (page data) and fact
 * names; it never sees fact values. Each suggestion must name a real field and a real confirmed fact, and then goes
 * through the same rules as a label match: sensitive questions stay with the user, selects need an exact option.
 */
async function mapWithAi(fields: FormField[], plan: PlannedField[], input: RehearsalInput): Promise<Set<string>> {
  const located = new Set<string>();
  if (!input.mapFields) return located;
  const usedKeys = new Set(plan.flatMap((field) => field.source?.type === 'FACT' ? [field.source.key] : []));
  const facts = input.facts.filter((fact) => fact.verified && fact.value.trim() && !usedKeys.has(fact.key));
  const open = plan.map((planned, index) => ({ planned, index, field: fields[index] })).filter(({ planned, field }) =>
    field && AI_FILLABLE.has(field.kind) && !planned.source && (planned.status === 'SKIPPED' || planned.status === 'NEEDS_USER_INPUT')
    && planned.reason.includes('None of your facts')).slice(0, MAX_AI_FIELDS);
  if (!open.length || !facts.length) return located;
  let suggestions: Array<{ index: number; key: string }>;
  try {
    suggestions = await input.mapFields(open.map(({ index, field }) => ({ index, label: field.label.slice(0, 200), kind: field.kind,
      options: field.options?.slice(0, 40).map((option) => option.text.slice(0, 80)) })), facts.map((fact) => fact.key).slice(0, 80));
  } catch { return located; }
  const allowed = new Set(open.map(({ index }) => index));
  const usedNow = new Set<string>();
  for (const suggestion of suggestions) {
    if (!allowed.has(suggestion.index) || located.has(plan[suggestion.index].ref) || usedNow.has(suggestion.key)) continue;
    const fact = facts.find((item) => item.key === suggestion.key);
    if (!fact) continue;
    // Re-plan this one field as if its label had matched the fact: same sensitive, select and length rules.
    const field = fields[suggestion.index];
    const [replanned] = planFields([{ ...field, label: `${field.label} ${fact.key}` }], [fact]);
    if (replanned.status !== 'PLANNED' || replanned.source?.type !== 'FACT') continue;
    plan[suggestion.index] = { ...replanned, label: plan[suggestion.index].label, reason: `From your fact "${fact.key}" (matched by AI; check it).` };
    located.add(field.ref);
    usedNow.add(fact.key);
  }
  return located;
}

// An open-ended question, as opposed to a short fact field ("Phone", "Portfolio URL").
const QUESTION_START = /^(why|what|how|describe|tell us|tell me|explain|share|give an example|walk us|in a few|briefly|please (describe|tell|explain|share)|anything else|is there anything)\b/i;
const MAX_DRAFT_QUESTIONS = 10;
export function isOpenQuestion(label: string, kind: FormField['kind']): boolean {
  const text = label.replace(/[*\s]+$/, '').trim();
  if (text.length < 12 || text.length > 500 || SENSITIVE_QUESTION.test(text)) return false;
  if (kind === 'textarea') return true;
  return kind === 'text' && (text.endsWith('?') || QUESTION_START.test(text));
}

/**
 * For open-ended questions nothing else covered, ask the drafter for answers grounded in confirmed facts. One call per
 * form. A draft is written into the field and read back like any value, but the field is marked draftedByAi: the report
 * asks the candidate to read it, and autopilot submit refuses to send a form that has one. Sensitive questions are
 * never sent, and any drafter failure leaves the rules-only plan as it was.
 */
async function draftOpenQuestions(fields: FormField[], plan: PlannedField[], input: RehearsalInput): Promise<Set<string>> {
  const drafted = new Set<string>();
  if (!input.draftAnswers) return drafted;
  const open = plan.map((planned, index) => ({ planned, index, field: fields[index] })).filter(({ planned, field }) =>
    field && !planned.source && (planned.status === 'SKIPPED' || planned.status === 'NEEDS_USER_INPUT')
    && planned.reason.includes('None of your facts') && isOpenQuestion(field.label, field.kind)).slice(0, MAX_DRAFT_QUESTIONS);
  if (!open.length) return drafted;
  let answers: Awaited<ReturnType<AnswerDrafter>>;
  try { answers = await input.draftAnswers(open.map(({ field }) => field.label.slice(0, 500))); } catch { return drafted; }
  for (const answer of answers) {
    const target = open[answer.index];
    const text = typeof answer.text === 'string' ? answer.text.trim() : '';
    if (!target || drafted.has(target.field.ref) || !text || !Array.isArray(answer.factKeys) || !answer.factKeys.length) continue;
    const limit = target.field.kind === 'textarea' ? 4000 : 500;
    plan[target.index] = { ...target.planned, status: 'PLANNED', action: 'FILL', value: text.slice(0, limit),
      source: { type: 'AI_DRAFT', factKeys: answer.factKeys.slice(0, 10).map(String) },
      reason: `AI draft from your facts (${answer.factKeys.slice(0, 5).join(', ')}). Read and edit it before you submit.` };
    drafted.add(target.field.ref);
  }
  return drafted;
}

/** Report without values: safe for logs and audit events (docs/automation-safety.md §8). */
export function summarizeForAudit(run: RehearsalResult) {
  return {
    status: run.status, adapterId: run.adapterId, submitted: run.submitted,
    fields: run.fields.map((field) => ({ kind: field.kind, required: field.required, status: field.status, filled: field.filled, verified: field.verified, source: field.source ?? null, locatedByAi: field.locatedByAi, draftedByAi: field.draftedByAi })),
  };
}

/**
 * Server-side prefill rehearsal for APPROVAL_REQUIRED mode (ADR-0001, IA-4).
 *
 * A rehearsal opens the employer's public application form in a server-controlled browser, fills
 * what the candidate's confirmed facts and approved materials support, reads every value back, and
 * returns a field-by-field report and screenshot for review. It never submits: the BrowserSession
 * port has no click or submit operation, so submission cannot happen through this module.
 */
import { planFields, type FormField, type PlanFact, type PlanMaterials, type PlannedField } from './field-plan.ts';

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
  screenshot(): Promise<Uint8Array>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------
// Use case.

export type RehearsalStatus = 'READY_FOR_REVIEW' | 'NEEDS_USER_INPUT' | 'BLOCKED' | 'FAILED';
export interface FieldReport extends PlannedField { filled: boolean; verified: boolean; locatedByAi: boolean }
export interface RehearsalResult {
  status: RehearsalStatus;
  adapterId: PrefillAdapterId | null;
  formUrl: string | null;
  reason: string;
  fields: FieldReport[];
  screenshot: Uint8Array | null;
  /** Always false. Present so callers and audit records state it explicitly. */
  submitted: false;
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
}

const result = (status: RehearsalStatus, reason: string, extra: Partial<RehearsalResult> = {}): RehearsalResult =>
  ({ status, reason, adapterId: null, formUrl: null, fields: [], screenshot: null, ...extra, submitted: false });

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

    const challenge = await session.detectChallenge();
    if (challenge !== 'NONE') {
      // Never solve or bypass: hand over to the candidate.
      return result('BLOCKED', challenge === 'LOGIN_REQUIRED' ? 'The portal asks you to sign in. Continue yourself.' : 'The portal shows a verification check. Continue yourself.',
        { adapterId: target.adapterId, formUrl: target.formUrl, screenshot: await session.screenshot() });
    }

    const fields = await session.listFields();
    if (!fields.length) return result('FAILED', 'No application form was found on the page.', { adapterId: target.adapterId, formUrl: target.formUrl, screenshot: await session.screenshot() });

    const plan = planFields(fields, input.facts, input.materials);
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

/**
 * Autopilot features, modelled on what single-user tools such as ApplyPilot do, and all OFF by default.
 *
 * - reuseAnswers: answers the user saved for screening questions are reused on later forms.
 * - sensitiveDefaults: user-set answers for work authorization, sponsorship, salary, notice, relocation
 *   and EEO questions are filled instead of pausing.
 * - submit: after every required field is filled and verified, the rehearsal clicks submit and checks
 *   for a confirmation page. An unconfirmed result is SUBMISSION_UNKNOWN and is never retried.
 *
 * sensitiveDefaults also requires JOBPILOT_DATA_ENCRYPTION_KEY; without it the flag stays off.
 *
 * JobPilot never stores external logins or session cookies (LinkedIn, Workday, Indeed…): users sign in
 * to those sites in their own Chrome and the extension fills the page there (docs/features/autopilot.md §1a).
 *
 * Deliberately not implemented: CAPTCHA solving (defeats the site's access control; see
 * docs/automation-safety.md §3). In a visible dev browser the run waits for the user to solve it instead.
 *
 * Turning any of these on changes the safety policy in docs/automation-safety.md §5–§7 and §12;
 * record that decision (ADR) and the per-portal review before enabling them in production.
 */
import type { PrefillAdapterId } from './prefill-rehearsal.ts';
import { ATS_PORTALS } from './ats-portals.ts';
import { SecretBox } from '../../security/src/secret-box.ts';
import { categorizeQuestion, normalizeQuestion, type SavedAnswer } from '../../application-answers/src/answers.ts';

export interface AutopilotFlags {
  reuseAnswers: boolean;
  sensitiveDefaults: boolean;
  submit: boolean;
  /** Portals allowed to submit; also requires `submit`. */
  submitAdapters: Set<PrefillAdapterId>;
  /**
   * Autopilot (Autonomous mode) may submit forms holding AI-drafted answers without the user reading them first.
   * Off by default. Approved submits never need it: there the user reads and approves the answers in the review.
   */
  submitAiAnswers?: boolean;
}

export const AUTOPILOT_OFF: AutopilotFlags = Object.freeze({ reuseAnswers: false, sensitiveDefaults: false, submit: false, submitAdapters: new Set<PrefillAdapterId>(), submitAiAnswers: false });

export function autopilotFlagsFromEnv(env: Record<string, string | undefined> = process.env): AutopilotFlags {
  const on = (name: string) => env[name] === 'true';
  const listed = (env.JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS ?? '').split(',').map((item) => item.trim());
  const encrypted = SecretBox.fromEnv(env) !== null;
  return {
    reuseAnswers: on('JOBPILOT_AUTOPILOT_REUSE_ANSWERS'),
    sensitiveDefaults: on('JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS') && encrypted,
    submit: on('JOBPILOT_AUTOPILOT_SUBMIT'),
    // Every adapter id is accepted (ats-portals.ts plus generic-rehearsal); unknown names are ignored.
    submitAdapters: new Set(([...ATS_PORTALS.map((portal) => portal.id), 'generic-rehearsal'] as PrefillAdapterId[]).filter((id) => listed.includes(id))),
    submitAiAnswers: on('JOBPILOT_AUTOPILOT_SUBMIT_AI_ANSWERS'),
  };
}

/**
 * The saved answer that applies to a form label, if the flags allow it.
 * Sensitive questions only ever use the user's answer to that question or a category default they set; ordinary
 * questions use a remembered question. Nothing is inferred from facts.
 */
export function findSavedAnswer(label: string, sensitive: boolean, answers: SavedAnswer[], flags: AutopilotFlags): SavedAnswer | null {
  if (!answers.length) return null;
  if (sensitive) {
    if (!flags.sensitiveDefaults) return null;
    const exact = savedQuestion(label, answers);
    if (exact) return exact; // the user's own answer to this very question beats their general default
    const category = categorizeQuestion(label);
    return category ? answers.find((item) => item.category === category && item.answer.trim()) ?? null : null;
  }
  if (!flags.reuseAnswers) return null;
  return savedQuestion(label, answers);
}

/** Page labels also carry field names and ids, so the saved question must appear within the label; the longest wins. */
function savedQuestion(label: string, answers: SavedAnswer[]): SavedAnswer | null {
  const text = ` ${normalizeQuestion(label)} `;
  return answers.filter((item) => item.question && item.question.length >= 10 && text.includes(` ${item.question} `) && item.answer.trim())
    .sort((a, b) => b.question!.length - a.question!.length)[0] ?? null;
}

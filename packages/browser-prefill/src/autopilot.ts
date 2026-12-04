/**
 * Autopilot features, modelled on what single-user tools such as ApplyPilot do, and all OFF by default.
 *
 * - reuseAnswers: answers the user saved for screening questions are reused on later forms.
 * - sensitiveDefaults: user-set answers for work authorization, sponsorship, salary, notice, relocation
 *   and EEO questions are filled instead of pausing.
 * - submit: after every required field is filled and verified, the rehearsal clicks submit and checks
 *   for a confirmation page. An unconfirmed result is SUBMISSION_UNKNOWN and is never retried.
 *
 * - atsLogin: when a portal shows a sign-in page, the user's stored (encrypted) login for that host is
 *   typed in. Passwords never reach a model.
 *
 * sensitiveDefaults and atsLogin also require JOBPILOT_DATA_ENCRYPTION_KEY; without it they stay off.
 *
 * Deliberately not implemented: CAPTCHA solving (defeats the site's access control; see
 * docs/automation-safety.md §3). In a visible dev browser the run waits for the user to solve it instead.
 *
 * Turning any of these on changes the safety policy in docs/automation-safety.md §5–§7 and §12;
 * record that decision (ADR) and the per-portal review before enabling them in production.
 */
import type { PrefillAdapterId } from './prefill-rehearsal.ts';
import { SecretBox } from '../../security/src/secret-box.ts';

export interface AutopilotFlags {
  reuseAnswers: boolean;
  sensitiveDefaults: boolean;
  submit: boolean;
  /** Portals allowed to submit; also requires `submit`. */
  submitAdapters: Set<PrefillAdapterId>;
  atsLogin: boolean;
}

export const AUTOPILOT_OFF: AutopilotFlags = Object.freeze({ reuseAnswers: false, sensitiveDefaults: false, submit: false, submitAdapters: new Set<PrefillAdapterId>(), atsLogin: false });

export function autopilotFlagsFromEnv(env: Record<string, string | undefined> = process.env): AutopilotFlags {
  const on = (name: string) => env[name] === 'true';
  const listed = (env.JOBPILOT_AUTOPILOT_SUBMIT_ADAPTERS ?? '').split(',').map((item) => item.trim());
  const encrypted = SecretBox.fromEnv(env) !== null;
  return {
    reuseAnswers: on('JOBPILOT_AUTOPILOT_REUSE_ANSWERS'),
    sensitiveDefaults: on('JOBPILOT_AUTOPILOT_SENSITIVE_DEFAULTS') && encrypted,
    atsLogin: on('JOBPILOT_AUTOPILOT_ATS_LOGIN') && encrypted,
    submit: on('JOBPILOT_AUTOPILOT_SUBMIT'),
    submitAdapters: new Set((['greenhouse-rehearsal', 'lever-rehearsal'] as PrefillAdapterId[]).filter((id) => listed.includes(id))),
  };
}

// ---------------------------------------------------------------------------------------------------
// Saved answers.

export type AnswerCategory =
  | 'WORK_AUTHORIZATION' | 'VISA_SPONSORSHIP' | 'SALARY' | 'NOTICE_PERIOD' | 'RELOCATION'
  | 'EEO_GENDER' | 'EEO_RACE_ETHNICITY' | 'EEO_VETERAN' | 'EEO_DISABILITY';
export const ANSWER_CATEGORIES: readonly AnswerCategory[] = ['WORK_AUTHORIZATION', 'VISA_SPONSORSHIP', 'SALARY', 'NOTICE_PERIOD', 'RELOCATION', 'EEO_GENDER', 'EEO_RACE_ETHNICITY', 'EEO_VETERAN', 'EEO_DISABILITY'];

// Order matters: sponsorship questions also mention "authorized", so they are checked first.
const CATEGORY_PATTERNS: Array<[AnswerCategory, RegExp]> = [
  ['VISA_SPONSORSHIP', /sponsor/i],
  ['WORK_AUTHORIZATION', /(legally )?authori[sz]ed to work|right to work|work permit|eligible to work/i],
  ['SALARY', /salary|compensation|\bpay\b|expected (rate|pay)/i],
  ['NOTICE_PERIOD', /notice period|earliest start|start date|when can you start/i],
  ['RELOCATION', /relocat/i],
  ['EEO_GENDER', /gender|\bsex\b/i],
  ['EEO_RACE_ETHNICITY', /race|ethnic|hispanic|latino/i],
  ['EEO_VETERAN', /veteran/i],
  ['EEO_DISABILITY', /disab/i],
];

export function categorizeQuestion(label: string): AnswerCategory | null {
  return CATEGORY_PATTERNS.find(([, pattern]) => pattern.test(label))?.[0] ?? null;
}

/** Lowercase, punctuation and "required" markers removed, so the same question matches across portals. */
export function normalizeQuestion(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/\(required\)|\*/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 300);
}

export interface SavedAnswer {
  /** Normalized question for a remembered screening answer; null for a category default. */
  question: string | null;
  category: AnswerCategory | null;
  answer: string;
}

/**
 * The saved answer that applies to a form label, if the flags allow it.
 * Sensitive questions only ever use a category default the user set; ordinary questions use an exact
 * remembered question. Nothing is inferred from facts.
 */
export function findSavedAnswer(label: string, sensitive: boolean, answers: SavedAnswer[], flags: AutopilotFlags): SavedAnswer | null {
  if (!answers.length) return null;
  if (sensitive) {
    if (!flags.sensitiveDefaults) return null;
    const category = categorizeQuestion(label);
    return category ? answers.find((item) => item.category === category && item.answer.trim()) ?? null : null;
  }
  if (!flags.reuseAnswers) return null;
  // Page labels also carry field names and ids, so the saved question must appear within the label.
  const text = ` ${normalizeQuestion(label)} `;
  return answers.find((item) => item.question && item.question.length >= 10 && text.includes(` ${item.question} `) && item.answer.trim()) ?? null;
}

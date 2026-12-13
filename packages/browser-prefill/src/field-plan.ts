/**
 * Decides what goes into each form field, without touching a browser. Pure, so every rule is unit-tested.
 *
 * The label-matching rules mirror apps/extension/fill-form.js (click-to-fill) so the extension and the
 * server-side rehearsal fill the same field with the same fact; tests/browser-prefill.test.ts checks parity.
 */
import { SENSITIVE_QUESTION } from '../../matching/src/matching.ts';
import { AUTOPILOT_OFF, findSavedAnswer, type AutopilotFlags } from './autopilot.ts';
import type { SavedAnswer } from '../../application-answers/src/answers.ts';

export type FieldKind = 'text' | 'email' | 'tel' | 'url' | 'number' | 'textarea' | 'select' | 'file' | 'checkbox' | 'radio' | 'password' | 'other';
export interface FormField {
  /** Opaque selector the browser adapter understands; never shown to users. */
  ref: string;
  label: string;
  kind: FieldKind;
  required: boolean;
  currentValue: string;
  /** A text box that keeps only a value chosen from its list. */
  combobox?: boolean;
  options?: Array<{ value: string; text: string }>;
}
export interface PlanFact { key: string; value: string; verified: boolean }
export interface PlanMaterials {
  /** Approved cover-letter text (status APPROVED in the materials table). */
  coverLetter?: string;
  /** Path to an approved CV export on the server's private storage. */
  resumePath?: string;
}

export type PlanStatus = 'PLANNED' | 'ALREADY_FILLED' | 'NEEDS_USER_INPUT' | 'NOT_SUPPORTED' | 'SKIPPED';
export interface PlannedField {
  ref: string; label: string; kind: FieldKind; required: boolean;
  status: PlanStatus;
  action?: 'FILL' | 'SELECT' | 'UPLOAD';
  /** What will be written: text for FILL, option value for SELECT, file path for UPLOAD. */
  value?: string;
  /** Where the value came from, for the review screen and provenance. */
  source?: { type: 'FACT'; key: string } | { type: 'MATERIAL'; name: 'COVER_LETTER' | 'RESUME' } | { type: 'SAVED_ANSWER'; category: string | null }
    /** An AI draft grounded in the named facts (keys only, never values). Always needs the candidate's review. */
    | { type: 'AI_DRAFT'; factKeys: string[] };
  reason: string;
}

// Same qualifier list and matching as the extension.
const QUALIFIERS = ['first', 'last', 'middle', 'given', 'family', 'company', 'employer', 'reference', 'referee', 'emergency', 'manager', 'confirm'];
const words = (text: string) => String(text || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
// HTML autocomplete tokens: "given-name"/"family-name" are the applicant's own first/last name, not a qualifier
// about someone else (as "given" and "family" are in free text). Mirrored in apps/extension/fill-form.js.
const AUTOCOMPLETE = (text: string) => String(text || '').replace(/\bgiven[-_ ]name\b/gi, 'first name').replace(/\bfamily[-_ ]name\b/gi, 'last name')
  .replace(/\badditional[-_ ]name\b/gi, 'middle name')
  .replace(/\blegal[-_ ]name\b/gi, 'full legal name');
const labelWords = (text: string) => { const label = AUTOCOMPLETE(text); return words(label).concat(words(label.replace(/([a-z])([A-Z])/g, '$1 $2'))); };

/** The fact whose key words all appear in the label; the most specific key wins. */
export function matchFact<T extends { key: string }>(labelText: string, facts: T[]): T | null {
  const label = labelWords(labelText);
  let best: T | null = null; let bestSize = 0;
  for (const fact of facts) {
    const key = words(fact.key);
    if (!key.length || !key.every((word) => label.includes(word))) continue;
    if (label.some((word) => QUALIFIERS.includes(word) && !key.includes(word))) continue;
    if (key.length > bestSize) { best = fact; bestSize = key.length; }
  }
  return best;
}

const RESUME_LABEL = /\b(resume|résumé|cv|curriculum)\b/i;
const COVER_LETTER_LABEL = /cover\s*letter/i;
const AUTOFILL_UPLOAD = /auto-?fill|parse (your|my)|import (from|your)/i;
const MAX_TEXT = 10_000;

/**
 * "Lagos, Nigeria" for place pickers, whose lists hold several cities of the same name. A CV stores its place as
 * "Lagos, Lagos, NG", so without a country fact the country's name comes from that code. Confirmed facts only.
 */
function placeToSearch(facts: PlanFact[]): string | null {
  const confirmed = (key: string) => facts.find((fact) => fact.verified && words(fact.key).join(' ') === key)?.value.trim();
  const parts = (confirmed('location') ?? '').split(',').map((part) => part.trim()).filter(Boolean);
  const last = parts.length > 1 ? parts[parts.length - 1] : '';
  const city = confirmed('city') || parts[0];
  const country = confirmed('country') || (/^[A-Z]{2}$/.test(last) ? new Intl.DisplayNames('en', { type: 'region' }).of(last) : last);
  return city && country ? `${city}, ${country}` : null;
}

export interface PlanOptions { answers?: SavedAnswer[]; flags?: AutopilotFlags }

export function planFields(fields: FormField[], facts: PlanFact[], materials: PlanMaterials = {}, options: PlanOptions = {}): PlannedField[] {
  const flags = options.flags ?? AUTOPILOT_OFF;
  const answers = options.answers ?? [];
  return fields.map((field): PlannedField => {
    const base = { ref: field.ref, label: field.label.slice(0, 120), kind: field.kind, required: field.required };
    if (field.kind === 'password') return { ...base, status: 'NOT_SUPPORTED', reason: 'Passwords are never filled.' };
    if (field.currentValue.trim()) return { ...base, status: 'ALREADY_FILLED', reason: 'Already has a value; left as it is.' };
    // Sensitive questions are always the candidate's own answer, even when a fact seems to match.
    const sensitive = SENSITIVE_QUESTION.test(field.label);
    // Saved answers apply only when an autopilot flag allows them (all off by default).
    const saved = findSavedAnswer(field.label, sensitive, answers, flags);
    if (saved && ['text', 'textarea', 'select', 'number'].includes(field.kind)) return fromSavedAnswer(base, field, saved);
    if (sensitive) return { ...base, status: 'NEEDS_USER_INPUT', reason: 'Sensitive or personal: answer this yourself.' };

    if (field.kind === 'file') {
      // "Autofill from resume" panes (Ashby and others) parse the upload and overwrite the form with their own guesses.
      if (AUTOFILL_UPLOAD.test(field.label)) return { ...base, status: 'SKIPPED', reason: 'Resume-parsing upload skipped; fields are filled from your confirmed facts instead.' };
      if (RESUME_LABEL.test(field.label) && materials.resumePath) {
        return { ...base, status: 'PLANNED', action: 'UPLOAD', value: materials.resumePath, source: { type: 'MATERIAL', name: 'RESUME' }, reason: 'Your approved CV export.' };
      }
      return outcomeForUnmatched(base, 'No approved file for this upload.');
    }
    // Ticking boxes is usually a declaration ("I confirm...", "I agree..."); the candidate does that.
    if (field.kind === 'checkbox' || field.kind === 'radio') return outcomeForUnmatched(base, 'Choices and declarations are yours to make.');

    if ((field.kind === 'textarea' || field.kind === 'text') && COVER_LETTER_LABEL.test(field.label)) {
      if (materials.coverLetter?.trim()) {
        return { ...base, status: 'PLANNED', action: 'FILL', value: materials.coverLetter.trim().slice(0, MAX_TEXT), source: { type: 'MATERIAL', name: 'COVER_LETTER' }, reason: 'Your approved cover letter.' };
      }
      return outcomeForUnmatched(base, 'No approved cover letter yet.');
    }

    const fact = matchFact(field.label, facts.filter((item) => item.key.trim() && item.value.trim()));
    if (!fact) return outcomeForUnmatched(base, 'None of your facts matches this field.');
    if (!fact.verified) return { ...base, status: 'NEEDS_USER_INPUT', source: { type: 'FACT', key: fact.key }, reason: `"${fact.key}" is not confirmed yet; confirm it to use it.` };

    if (field.kind === 'select') {
      const option = field.options?.find((item) => item.text.trim().toLowerCase() === fact.value.trim().toLowerCase());
      if (!option) return { ...base, status: 'NEEDS_USER_INPUT', source: { type: 'FACT', key: fact.key }, reason: `No option matches your "${fact.key}" exactly.` };
      return { ...base, status: 'PLANNED', action: 'SELECT', value: option.value, source: { type: 'FACT', key: fact.key }, reason: `From your fact "${fact.key}".` };
    }
    if (field.kind === 'other') return { ...base, status: 'NOT_SUPPORTED', reason: 'This kind of field is not filled automatically.' };
    const value = field.combobox && ['city', 'location'].includes(words(fact.key).join(' ')) ? placeToSearch(facts) ?? fact.value : fact.value;
    return { ...base, status: 'PLANNED', action: 'FILL', value: value.slice(0, MAX_TEXT), source: { type: 'FACT', key: fact.key }, reason: `From your fact "${fact.key}".` };
  });
}

function fromSavedAnswer(base: Pick<PlannedField, 'ref' | 'label' | 'kind' | 'required'>, field: FormField, saved: SavedAnswer): PlannedField {
  const source = { type: 'SAVED_ANSWER' as const, category: saved.category };
  const reason = saved.category ? `Your saved default for ${saved.category.toLowerCase().replace(/_/g, ' ')}.` : 'Your saved answer to this question.';
  if (field.kind === 'select') {
    const option = field.options?.find((item) => item.text.trim().toLowerCase() === saved.answer.trim().toLowerCase());
    if (!option) return { ...base, status: 'NEEDS_USER_INPUT', source, reason: 'No option matches your saved answer exactly.' };
    return { ...base, status: 'PLANNED', action: 'SELECT', value: option.value, source, reason };
  }
  return { ...base, status: 'PLANNED', action: 'FILL', value: saved.answer.slice(0, MAX_TEXT), source, reason };
}

function outcomeForUnmatched(base: Pick<PlannedField, 'ref' | 'label' | 'kind' | 'required'>, reason: string): PlannedField {
  return base.required ? { ...base, status: 'NEEDS_USER_INPUT', reason: `Required. ${reason}` } : { ...base, status: 'SKIPPED', reason };
}

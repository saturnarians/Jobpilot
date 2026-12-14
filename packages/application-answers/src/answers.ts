/**
 * Saved application answers: the question categories JobPilot recognises and how questions are normalised
 * so the same question matches across portals. Used by the planner, the extension fill data and the API.
 */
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

/**
 * "Can you work here without sponsorship?" turns a yes/no default upside down: "No, I need no sponsorship" would read as
 * "No, I cannot". Such a question belongs to no category, so only the user's answer to that very question is used.
 */
const TURNED_AROUND = /\b(without|not (need|requir\w*)|no need|don'?t (need|require))\b/i;

export function categorizeQuestion(label: string): AnswerCategory | null {
  if (/sponsor|visa|permit|authori[sz]/i.test(label) && TURNED_AROUND.test(label)) return null;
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

/** "Q: …\nA: …" blocks from an approved screening-answers material; unanswered questions are skipped. */
export function parseScreeningContent(content: string): Array<{ key: string; value: string }> {
  return content.split(/\n\s*\n/).flatMap((block) => {
    const match = block.match(/^Q:\s*([\s\S]+?)\nA:\s*([\s\S]+)$/);
    if (!match || /^\[Needs your input/.test(match[2].trim())) return [];
    const key = normalizeQuestion(match[1]);
    return key.length >= 10 ? [{ key, value: match[2].trim() }] : [];
  });
}

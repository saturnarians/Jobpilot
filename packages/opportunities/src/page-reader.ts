/**
 * Reads an official program page into a draft listing (docs/features/opportunities.md#pasting-a-program-page).
 * Rules only, no AI: free, predictable, and the user confirms or corrects every field before anything is saved.
 * A field the page doesn't state clearly is left empty or UNKNOWN/NOT_STATED, never guessed.
 */

export const KINDS = ['SCHOLARSHIP', 'GRANT', 'FELLOWSHIP'] as const;
export const LEVELS = ['ANY', 'UNDERGRADUATE', 'MASTERS', 'PHD', 'POSTDOC', 'PROFESSIONAL'] as const;
export const FEES = ['NONE', 'FEE', 'UNKNOWN'] as const;
export const AI_POLICIES = ['BANNED', 'DISCLOSE', 'ALLOWED', 'NOT_STATED'] as const;
export type Kind = typeof KINDS[number];
export type Level = typeof LEVELS[number];
export type Fee = typeof FEES[number];
export type AiPolicy = typeof AI_POLICIES[number];

export interface DraftListing {
  officialUrl: string;
  kind: Kind;
  title: string;
  provider: string;
  summary: string | null;
  deadline: string | null;
  rolling: boolean;
  amount: string | null;
  level: Level;
  countries: string | null;
  applicationFee: Fee;
  aiPolicy: AiPolicy;
  requirements: string[];
  /**
   * Set when the deadline was written in numbers only and could be read two ways (03/04/2027): the date chosen by the
   * site's convention, and the text as written, so the form can ask the user to check it.
   */
  deadlineCheck: { written: string; read: string; other: string } | null;
  /** What the reader could not find, in plain words, so the form can ask for it. */
  missing: string[];
}

/** Day or month first. Most of the world writes the day first; the US (and the Philippines) the month. */
export type DateOrder = 'DMY' | 'MDY';
export interface FoundDate { iso: string; index: number; written: string; /** The other reading, when both are real days. */ other: string | null }

/** The convention a site most likely uses, from its address: .gov, .edu, .mil, .us and .ph are month first. */
export function dateOrderFor(hostname: string): DateOrder {
  return /\.(us|gov|edu|mil|ph)$/i.test(hostname) ? 'MDY' : 'DMY';
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH = `(${MONTHS.join('|')}|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\\.?`;
const DAY = '(\\d{1,2})(?:st|nd|rd|th)?';
const DATE_PATTERNS: Array<[RegExp, (match: RegExpMatchArray) => [number, string, number]]> = [
  [new RegExp(`\\b${DAY}\\s+(?:of\\s+)?${MONTH},?\\s+(20\\d\\d)\\b`, 'gi'), (m) => [Number(m[1]), m[2]!, Number(m[3])]],
  [new RegExp(`\\b${MONTH}\\s+${DAY},?\\s+(20\\d\\d)\\b`, 'gi'), (m) => [Number(m[2]), m[1]!, Number(m[3])]],
];
const DEADLINE_WORDS = /\b(deadline|closing date|closes|close on|apply by|applications? (?:close|due|must be (?:submitted|received))|due date|last date|submission date|until)\b/i;
const ROLLING = /\b(rolling basis|rolling admissions?|accepted (?:all|throughout the) year|all year round|no (?:fixed )?deadline|open all year)\b/i;

const monthIndex = (name: string) => {
  const short = name.toLowerCase().replace('.', '').slice(0, 3);
  return MONTHS.findIndex((month) => month.startsWith(short));
};

/** ISO date for a valid day, else null (31 February is not a day). */
export function isoDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

/**
 * Dates in a piece of text, in order: written months ("15 March 2027", "March 15, 2027"), year first (2027-03-15,
 * 2027/03/15), and numbers only (25/03/2027, 03.04.2027). A numbers-only date with a part over 12 has one reading.
 * When both parts are 12 or less it has two; `order` picks one and `other` keeps the second, so it can be checked.
 */
export function findDates(text: string, order: DateOrder = 'DMY'): FoundDate[] {
  const found: FoundDate[] = [];
  for (const [pattern, parts] of DATE_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const [day, month, year] = parts(match);
      const iso = isoDate(year, monthIndex(month), day);
      if (iso) found.push({ iso, index: match.index ?? 0, written: match[0], other: null });
    }
  }
  for (const match of text.matchAll(/\b(20\d\d)[-/](\d{1,2})[-/](\d{1,2})\b/g)) {
    const iso = isoDate(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (iso) found.push({ iso, index: match.index ?? 0, written: match[0], other: null });
  }
  // Numbers only, day/month/year or month/day/year, with the same separator twice. Years are always four digits.
  for (const match of text.matchAll(/(?<![\d./-])(\d{1,2})([./-])(\d{1,2})\2(20\d\d)(?![\d./-]*\d)/g)) {
    const [first, second, year] = [Number(match[1]), Number(match[3]), Number(match[4])];
    const dayFirst = isoDate(year, second - 1, first);
    const monthFirst = isoDate(year, first - 1, second);
    if (!dayFirst && !monthFirst) continue;
    const both = dayFirst && monthFirst && dayFirst !== monthFirst;
    const iso = both ? (order === 'DMY' ? dayFirst : monthFirst)! : (dayFirst ?? monthFirst)!;
    found.push({ iso, index: match.index ?? 0, written: match[0], other: both ? (order === 'DMY' ? monthFirst : dayFirst) : null });
  }
  return found.sort((a, b) => a.index - b.index);
}

/** The dates in a piece of text as ISO days (day first for numbers-only dates). */
export function datesIn(text: string, order: DateOrder = 'DMY'): string[] {
  return findDates(text, order).map((date) => date.iso);
}

/**
 * The deadline: the earliest date on or after today in a sentence that talks about a deadline. A page that only
 * mentions dates elsewhere (start of study, results) gives no deadline, so the user types it from the page.
 */
export function findDeadline(text: string, today: string, order: DateOrder = 'DMY'): FoundDate | null {
  const candidates = text.split(/(?<=[.!?\n])\s+/).filter((sentence) => DEADLINE_WORDS.test(sentence))
    .flatMap((sentence) => findDates(sentence, order)).filter((date) => date.iso >= today).sort((a, b) => a.iso.localeCompare(b.iso));
  return candidates[0] ?? null;
}

const has = (text: string, pattern: RegExp) => pattern.test(text);

/** What the program says about AI-written applications. Only an explicit statement counts. */
export function findAiPolicy(text: string): AiPolicy {
  const sentences = text.split(/(?<=[.!?\n])\s+/).filter((sentence) => /\b(artificial intelligence|generative ai|ai[- ](?:generated|written|tools?)|chatgpt|large language model|llm)\b/i.test(sentence));
  if (!sentences.length) return 'NOT_STATED';
  const joined = sentences.join(' ');
  if (has(joined, /\b(not (?:be )?(?:permitted|allowed|accepted)|prohibited|forbidden|must not|may not|disqualif|will be rejected|strictly|do not use)\b/i)) return 'BANNED';
  if (has(joined, /\b(disclose|declare|acknowledge|state (?:that|if|where)|indicate (?:that|if|where)|transparent)\b/i)) return 'DISCLOSE';
  if (has(joined, /\b(may use|can use|are allowed|is allowed|permitted to use|welcome to use)\b/i)) return 'ALLOWED';
  return 'NOT_STATED';
}

export function findFee(text: string): Fee {
  if (has(text, /\b(no application fee|free to apply|application is free|there is no (?:fee|charge) to apply|no fee (?:is )?(?:required|charged))\b/i)) return 'NONE';
  if (has(text, /\b(application fee|processing fee|non-refundable fee)\b/i)) return 'FEE';
  return 'UNKNOWN';
}

export function guessKind(text: string, title: string): Kind {
  const count = (pattern: RegExp) => (title.match(pattern)?.length ?? 0) * 10 + (text.match(pattern)?.length ?? 0);
  const scores: Array<[Kind, number]> = [['FELLOWSHIP', count(/\bfellowships?\b/gi)], ['GRANT', count(/\bgrants?\b/gi)], ['SCHOLARSHIP', count(/\b(scholarships?|bursar(?:y|ies))\b/gi)]];
  return scores.sort((a, b) => b[1] - a[1])[0]![1] > 0 ? scores[0]![0] : 'SCHOLARSHIP';
}

export function guessLevel(text: string): Level {
  const hits: Array<[Level, RegExp]> = [['POSTDOC', /\b(post-?doctoral|postdoc)\b/i], ['PHD', /\b(ph\.?d|doctoral|doctorate)\b/i],
    ['MASTERS', /\b(master['’]?s|msc|m\.sc|mba|llm|postgraduate taught)\b/i], ['UNDERGRADUATE', /\b(undergraduate|bachelor['’]?s|first degree)\b/i],
    ['PROFESSIONAL', /\b(mid-career|early-career professionals?|professional development|years of (?:work|professional) experience)\b/i]];
  const found = hits.filter(([, pattern]) => pattern.test(text));
  return found.length === 1 ? found[0]![0] : 'ANY';
}

const REQUIREMENTS: Array<[string, RegExp]> = [
  ['Personal statement or essay', /\b(personal statement|statement of purpose|motivation letter|letter of motivation|essays?)\b/i],
  ['Reference letters', /\b(references?|referees?|recommendation letters?|letters? of recommendation)\b/i],
  ['Academic transcripts', /\b(transcripts?|academic records?)\b/i],
  ['CV or résumé', /\b(cv|curriculum vitae|r[ée]sum[ée])\b/i],
  ['Research proposal', /\b(research proposal|project proposal|study plan)\b/i],
  ['English test (IELTS/TOEFL)', /\b(ielts|toefl|english language (?:test|requirement|proficiency))\b/i],
  ['Passport or ID', /\b(passport|national id)\b/i],
  ['Admission offer', /\b(offer of admission|admission letter|unconditional offer|conditional offer)\b/i],
  ['Interview', /\binterviews?\b/i],
];

export function findRequirements(text: string): string[] {
  return REQUIREMENTS.filter(([, pattern]) => pattern.test(text)).map(([label]) => label);
}

export function findAmount(text: string): string | null {
  if (/\bfully[- ]funded\b/i.test(text)) return 'Fully funded';
  const money = text.match(/(?:[$£€₦]|USD|GBP|EUR|NGN)\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:k|million))?/i);
  return money ? `Up to ${money[0].replace(/\s+/g, ' ')}` : null;
}

const decode = (value: string) => value.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))).replace(/\s+/g, ' ').trim();

const meta = (html: string, name: string) => {
  const tag = html.match(new RegExp(`<meta\\s(?:[^>"']|"[^"]*"|'[^']*')*?(?:property|name)=["']${name}["'](?:[^>"']|"[^"]*"|'[^']*')*>`, 'i'))?.[0];
  // The closing quote must match the opening one: content="Master's study" keeps its apostrophe.
  const content = tag?.match(/content=(["'])(.*?)\1/i)?.[2];
  return content ? decode(content) : null;
};

const clip = (value: string | null, max: number) => value ? (value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value) : null;

export function readProgramPage(input: { url: string; html: string; today: string }): DraftListing {
  const html = input.html.slice(0, 2_000_000);
  // Line breaks are kept for sentence splitting: decode() would fold them, so read the text before decoding spaces.
  const text = html.replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|section|td)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ').split('\n').map(decode).filter(Boolean).join('\n').slice(0, 200_000);
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
  const title = clip(meta(html, 'og:title') ?? (h1 ? decode(h1.replace(/<[^>]+>/g, ' ')) : null) ?? decode(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ''), 200) ?? '';
  const host = new URL(input.url).hostname.replace(/^www\./, '');
  const provider = clip(meta(html, 'og:site_name') ?? host, 200)!;
  const rolling = ROLLING.test(text);
  const found = rolling ? null : findDeadline(text, input.today, dateOrderFor(host));
  const deadline = found?.iso ?? null;
  const draft: DraftListing = {
    officialUrl: input.url, kind: guessKind(text, title), title, provider,
    summary: clip(meta(html, 'og:description') ?? meta(html, 'description'), 2000), deadline, rolling,
    amount: findAmount(text), level: guessLevel(text), countries: null,
    applicationFee: findFee(text), aiPolicy: findAiPolicy(text), requirements: findRequirements(text),
    deadlineCheck: found?.other ? { written: found.written, read: found.iso, other: found.other } : null, missing: [],
  };
  if (!title) draft.missing.push('the name of the program');
  if (!deadline && !rolling) draft.missing.push('the deadline (copy it from the page)');
  if (draft.applicationFee === 'UNKNOWN') draft.missing.push('whether there is an application fee');
  if (draft.aiPolicy === 'NOT_STATED') draft.missing.push('the rules on AI (the page says nothing: assume AI-written text is not allowed)');
  return draft;
}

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
  /** What the reader could not find, in plain words, so the form can ask for it. */
  missing: string[];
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

/** Written dates in a piece of text, in order. Numeric dates like 03/04/2027 are skipped: their order differs by country. */
export function datesIn(text: string): string[] {
  const found: Array<[number, string]> = [];
  for (const [pattern, parts] of DATE_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const [day, month, year] = parts(match);
      const iso = isoDate(year, monthIndex(month), day);
      if (iso) found.push([match.index ?? 0, iso]);
    }
  }
  for (const match of text.matchAll(/\b(20\d\d)-(\d\d)-(\d\d)\b/g)) {
    const iso = isoDate(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (iso) found.push([match.index ?? 0, iso]);
  }
  return found.sort((a, b) => a[0] - b[0]).map(([, iso]) => iso);
}

/**
 * The deadline: the earliest date on or after today in a sentence that talks about a deadline. A page that only
 * mentions dates elsewhere (start of study, results) gives no deadline, so the user types it from the page.
 */
export function findDeadline(text: string, today: string): string | null {
  const candidates = text.split(/(?<=[.!?\n])\s+/).filter((sentence) => DEADLINE_WORDS.test(sentence))
    .flatMap((sentence) => datesIn(sentence)).filter((date) => date >= today).sort();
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
  const deadline = rolling ? null : findDeadline(text, input.today);
  const draft: DraftListing = {
    officialUrl: input.url, kind: guessKind(text, title), title, provider,
    summary: clip(meta(html, 'og:description') ?? meta(html, 'description'), 2000), deadline, rolling,
    amount: findAmount(text), level: guessLevel(text), countries: null,
    applicationFee: findFee(text), aiPolicy: findAiPolicy(text), requirements: findRequirements(text), missing: [],
  };
  if (!title) draft.missing.push('the name of the program');
  if (!deadline && !rolling) draft.missing.push('the deadline (copy it from the page)');
  if (draft.applicationFee === 'UNKNOWN') draft.missing.push('whether there is an application fee');
  if (draft.aiPolicy === 'NOT_STATED') draft.missing.push('the rules on AI (the page says nothing: assume AI-written text is not allowed)');
  return draft;
}

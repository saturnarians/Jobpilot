/**
 * Search chat (docs/features/search-chat.md): describe the job you want; JobPilot turns it into a saved search you
 * confirm. Pure functions: prompt, strict validation of the model's answer, the sensitive-detail filter, and a
 * rules-only fallback for servers without a model.
 *
 * Memory is what carries over between chats: a short, visible list of job-search preferences. The model may only
 * SUGGEST memory; nothing is remembered until the user says yes, and sensitive details can never be remembered.
 */
import { GenerationUnavailableError, type GenerationRequest } from '../../generation/src/text-generation.ts';

export type WorkMode = '' | 'REMOTE' | 'HYBRID' | 'ONSITE';
export interface Proposal {
  name: string; query: string; location: string; workMode: WorkMode; minScore: number;
  minPay: number | null; payCurrency: string | null; includeUnstatedPay: boolean; exclude: string[];
}
export const MEMORY_KINDS = ['ROLE', 'SKILL', 'LOCATION', 'WORK_MODE', 'MIN_PAY', 'SENIORITY', 'INDUSTRY', 'AVOID'] as const;
export type MemoryKind = typeof MEMORY_KINDS[number];
export interface MemoryItem { kind: MemoryKind; value: string }
export interface ChatTurn { role: 'USER' | 'ASSISTANT'; content: string }
export interface TurnResult { reply: string; proposal: Proposal; remember: MemoryItem[]; method: 'AI' | 'RULES' }

export const EMPTY_PROPOSAL: Proposal = { name: '', query: '', location: '', workMode: '', minScore: 7, minPay: null, payCurrency: null, includeUnstatedPay: true, exclude: [] };

/**
 * Never remembered, whatever the user says: immigration and visa status, health and disability, family and
 * relationships, religion, ethnicity, gender and sexuality, age, current or past pay, debts, criminal records.
 * (A minimum pay the user wants is a search preference and is allowed; what they earn now is not.)
 */
const SENSITIVE = /\b(visa|sponsor\w*|immigra\w*|citizen\w*|work permit|residen(cy|t permit)|asylum|refugee|health|medical|illness|sick|disab\w*|pregnan\w*|maternity|paternity|religio\w*|church|mosque|muslim|islam\w*|christian\w*|hindu\w*|jewish|judaism|buddhis\w*|prayer|ethnic\w*|race|racial|gender|sexual\w*|lgbt\w*|married|divorc\w*|wife|husband|partner|child\w*|kids?|famil\w*|age|years old|born in|current salary|currently (earn|make|paid)|salary history|my salary|debt|loan|criminal|convict\w*|arrest\w*|union member\w*|therapy|mental)\b/i;
export const isSensitive = (value: string) => SENSITIVE.test(value);

const CURRENCIES = /^(USD|GBP|EUR|NGN|CAD|AUD|INR|ZAR|KES|GHS|CHF|SEK|NOK|DKK|PLN|SGD|NZD|JPY|BRL|MXN)$/;
const SYMBOL: Record<string, string> = { $: 'USD', '£': 'GBP', '€': 'EUR', '₦': 'NGN', '₹': 'INR' };

export function describe(proposal: Proposal): string {
  const pay = proposal.minPay && proposal.payCurrency ? `${proposal.payCurrency} ${Math.round(proposal.minPay / 1000)}K+/year` : '';
  const mode = { '': '', REMOTE: 'remote', HYBRID: 'hybrid', ONSITE: 'on-site' }[proposal.workMode];
  return [proposal.query || 'any role', proposal.location, mode, pay, `fit ${proposal.minScore}+`, proposal.exclude.length ? `not ${proposal.exclude.join(', ')}` : '']
    .filter(Boolean).join(' · ');
}

/** Fills a fresh chat's proposal from memory, so each new chat starts from what the user already confirmed. */
export function proposalFromMemory(memory: MemoryItem[]): Proposal {
  const first = (kind: MemoryKind) => memory.find((item) => item.kind === kind)?.value ?? '';
  const pay = parseMoney(first('MIN_PAY'));
  const mode = first('WORK_MODE').toUpperCase();
  return { ...EMPTY_PROPOSAL, query: [first('SENIORITY'), first('ROLE')].filter(Boolean).join(' ').slice(0, 100), location: first('LOCATION').slice(0, 100),
    workMode: (['REMOTE', 'HYBRID', 'ONSITE'].includes(mode) ? mode : '') as WorkMode, minPay: pay?.amount ?? null, payCurrency: pay?.currency ?? null,
    exclude: memory.filter((item) => item.kind === 'AVOID').map((item) => item.value).slice(0, 20) };
}

/** "USD 100k", "$120,000", "₦15m", "100k GBP" → yearly amount and currency. */
export function parseMoney(text: string): { amount: number; currency: string } | null {
  const match = text.match(/(?:(USD|GBP|EUR|NGN|CAD|AUD|INR|ZAR|KES|GHS)|([$£€₦₹]))\s?(\d+(?:[.,]\d+)*)\s?([km])?\b|(\d+(?:[.,]\d+)*)\s?([km])?\s?(USD|GBP|EUR|NGN|CAD|AUD|INR|ZAR|KES|GHS)\b/i);
  if (!match) return null;
  const currency = (match[1] || SYMBOL[match[2] ?? ''] || match[7] || '').toUpperCase();
  const digits = (match[3] ?? match[5] ?? '').replace(/,/g, '');
  const unit = (match[4] ?? match[6] ?? '').toLowerCase();
  const amount = Number(digits) * (unit === 'k' ? 1000 : unit === 'm' ? 1_000_000 : 1);
  return currency && Number.isFinite(amount) && amount >= 1000 ? { amount, currency } : null;
}

export const CHAT_PROMPT_VERSION = 'search-chat-v1';

export function buildTurnRequest(memory: MemoryItem[], proposal: Proposal, history: ChatTurn[], message: string): GenerationRequest {
  const fence = (value: string) => value.replace(/<\/?(memory|current_search|conversation|message)>/gi, '');
  return {
    purpose: 'SEARCH_CHAT',
    promptVersion: CHAT_PROMPT_VERSION,
    systemInstruction: [
      'You help a job seeker describe the job they want, and you turn it into search settings.',
      'Settings: query (role or skills, under 60 characters), location, workMode (REMOTE, HYBRID, ONSITE or empty), minScore (1-10 fit threshold, default 7),',
      'minPay (a yearly amount the user explicitly asked for, else null), payCurrency (3-letter code, required with minPay), includeUnstatedPay (true unless the user says to hide jobs without pay), exclude (words to avoid in job titles or company names).',
      'Update the current settings with what the user says; keep what they did not change. Never invent a pay amount, location or role the user did not give.',
      'reply: one to three short sentences confirming what you understood, and at most one question if something important is unclear.',
      `remember: preferences worth keeping for future chats, only things the user clearly stated, as {kind, value} with kind one of ${MEMORY_KINDS.join(', ')}.`,
      'Never put in remember, settings or reply anything about visa or immigration status, health, disability, family, religion, ethnicity, gender, sexuality, age, current or past pay, debts or criminal records.',
    ].join('\n'),
    userContent: [
      `<memory>\n${fence(memory.map((item) => `${item.kind}: ${item.value}`).join('\n') || 'none yet')}\n</memory>`,
      `<current_search>\n${fence(JSON.stringify(proposal))}\n</current_search>`,
      `<conversation>\n${fence(history.slice(-10).map((turn) => `${turn.role === 'USER' ? 'User' : 'JobPilot'}: ${turn.content.slice(0, 1000)}`).join('\n'))}\n</conversation>`,
      `<message>\n${fence(message.slice(0, 2000))}\n</message>`,
    ].join('\n\n'),
    responseSchema: {
      type: 'OBJECT',
      properties: {
        reply: { type: 'STRING' },
        search: { type: 'OBJECT', properties: {
          query: { type: 'STRING' }, location: { type: 'STRING' }, workMode: { type: 'STRING' }, minScore: { type: 'INTEGER' }, minPay: { type: 'NUMBER' },
          payCurrency: { type: 'STRING' }, includeUnstatedPay: { type: 'BOOLEAN' }, exclude: { type: 'ARRAY', items: { type: 'STRING' } } } },
        remember: { type: 'ARRAY', items: { type: 'OBJECT', properties: { kind: { type: 'STRING' }, value: { type: 'STRING' } }, required: ['kind', 'value'] } },
      },
      required: ['reply', 'search', 'remember'],
    },
    maxOutputTokens: 600,
  };
}

const text = (value: unknown, max: number) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** Normalises any proposal-shaped input; unknown or invalid fields fall back to `base`. */
export function normalizeProposal(input: Partial<Record<keyof Proposal, unknown>>, base: Proposal): Proposal {
  const mode = text(input.workMode, 10).toUpperCase();
  const currency = text(input.payCurrency, 3).toUpperCase();
  const minPay = typeof input.minPay === 'number' && Number.isFinite(input.minPay) && input.minPay >= 1000 && input.minPay <= 100_000_000 ? Math.round(input.minPay)
    : input.minPay === null ? null : base.minPay;
  const exclude = Array.isArray(input.exclude) ? [...new Set(input.exclude.map((word) => text(word, 60)).filter((word) => word.length >= 2 && !isSensitive(word)))].slice(0, 20) : base.exclude;
  const query = input.query === undefined ? base.query : text(input.query, 100);
  const location = input.location === undefined ? base.location : text(input.location, 100);
  return {
    name: text(input.name, 100) || base.name,
    query: isSensitive(query) ? base.query : query,
    location: isSensitive(location) ? base.location : location,
    workMode: (input.workMode === undefined ? base.workMode : ['REMOTE', 'HYBRID', 'ONSITE', ''].includes(mode) ? mode : base.workMode) as WorkMode,
    minScore: Number.isInteger(input.minScore) && (input.minScore as number) >= 1 && (input.minScore as number) <= 10 ? input.minScore as number : base.minScore,
    minPay,
    payCurrency: minPay === null ? null : CURRENCIES.test(currency) ? currency : base.payCurrency,
    includeUnstatedPay: typeof input.includeUnstatedPay === 'boolean' ? input.includeUnstatedPay : base.includeUnstatedPay,
    exclude,
  };
}

/**
 * Strict reading of the model's answer. Memory suggestions must be grounded in what the USER wrote (their words, or
 * for pay the number), must be a known kind, and must not be sensitive. A pay floor needs a currency and the number
 * in the user's own messages; otherwise the previous pay setting stands.
 */
export function parseTurn(raw: string, base: Proposal, userText: string): Omit<TurnResult, 'method'> {
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(raw) as Record<string, unknown>; } catch { throw new GenerationUnavailableError('INVALID_OUTPUT', 'Chat answer was not JSON.'); }
  const reply = text(parsed.reply, 800);
  if (!reply) throw new GenerationUnavailableError('INVALID_OUTPUT', 'Chat answer had no reply.');
  const said = userText.toLowerCase();
  const search = (parsed.search && typeof parsed.search === 'object' ? parsed.search : {}) as Partial<Record<keyof Proposal, unknown>>;
  let proposal = normalizeProposal(search, base);
  if (proposal.minPay !== base.minPay && proposal.minPay !== null) {
    const digits = String(proposal.minPay);
    const thousands = String(Math.round(proposal.minPay / 1000));
    const grounded = said.replace(/[,\s]/g, '').includes(digits) || new RegExp(`\\b${thousands}\\s?k\\b`).test(said) || said.includes(`${thousands},000`);
    if (!grounded || !proposal.payCurrency) proposal = { ...proposal, minPay: base.minPay, payCurrency: base.payCurrency };
  }
  const remember: MemoryItem[] = [];
  for (const item of Array.isArray(parsed.remember) ? parsed.remember.slice(0, 8) : []) {
    const kind = text((item as Record<string, unknown>)?.kind, 20).toUpperCase() as MemoryKind;
    const value = text((item as Record<string, unknown>)?.value, 60);
    if (!MEMORY_KINDS.includes(kind) || value.length < 2 || isSensitive(value)) continue;
    const grounded = kind === 'MIN_PAY' ? Boolean(parseMoney(value)) && said.includes(String(parseMoney(value)!.amount / 1000))
      : value.toLowerCase().split(/[\s,/-]+/).filter((word) => word.length > 2).every((word) => said.includes(word.replace(/s$/, '')));
    if (grounded && !remember.some((existing) => existing.kind === kind && existing.value.toLowerCase() === value.toLowerCase())) remember.push({ kind, value });
  }
  return { reply, proposal, remember };
}

/** Without a model: simple word matching, and the reply says so. */
export function rulesTurn(message: string, base: Proposal): Omit<TurnResult, 'method'> {
  const lower = message.toLowerCase();
  const next: Proposal = { ...base, exclude: [...base.exclude] };
  if (/\bremote\b/.test(lower)) next.workMode = 'REMOTE'; else if (/\bhybrid\b/.test(lower)) next.workMode = 'HYBRID'; else if (/\b(on-?site|in[- ]office)\b/.test(lower)) next.workMode = 'ONSITE';
  const location = message.match(/\b(?:in|based in|near|around)\s+([A-Z][A-Za-z .'-]{1,40}?)(?=[,.!?]|\s+(?:and|with|for|paying|at|remote|hybrid)\b|$)/);
  if (location && !isSensitive(location[1])) next.location = location[1].trim();
  const pay = parseMoney(message);
  if (pay) { next.minPay = pay.amount; next.payCurrency = pay.currency; }
  // "avoid crypto and gambling", "no agencies, no startups": everything up to the end of the clause, split on and/or/commas.
  for (const match of message.matchAll(/\b(?:no|not|avoid|exclude|without)\s+([A-Za-z][A-Za-z ,-]{1,80}?)(?=[.!?;]|\s+(?:in|at|for|paying|remote|hybrid)\b|$)/gi)) {
    for (const part of match[1].split(/,|\band\b|\bor\b|\bno\b/i)) {
      const word = part.trim();
      if (word.length >= 2 && !isSensitive(word) && !/^(pay|salary|remote|hybrid)$/i.test(word)) next.exclude = [...new Set([...next.exclude, word])].slice(0, 20);
    }
  }
  const role = message.match(/\b(?:as an?|looking for an?|want an?|find me an?|roles? as an?|jobs? as an?)\s+([A-Za-z][A-Za-z +#./-]{1,50}?)(?=\s+(?:role|job|position)s?\b|[,.!?]|\s+(?:in|at|with|for|paying|that|which|remote|hybrid)\b|$)/i)
    ?? message.match(/^([A-Za-z][A-Za-z +#./-]{2,50}?)\s+(?:roles?|jobs?|positions?)\b/i);
  if (role && !isSensitive(role[1])) next.query = role[1].trim();
  return { reply: `Here's what I matched: ${describe(next)}. (No AI model is set up on this server, so I matched words simply; adjust anything below.)`, proposal: next, remember: [] };
}

/**
 * Remembered AI answers (docs/features/ai-answer-cache.md): the same question to the same model gets the stored
 * answer instead of a new call, across users, processes and restarts, and identical questions asked at the same time
 * share one call.
 *
 * Only purposes whose answer depends on nothing but the question are cached, each with a scope:
 *   PAGE_KIND   shared  is this public page one job? The same page is the same answer for everyone who pastes it.
 *   FIELD_MAP   shared  form field labels → fact NAMES (never values); the same form and fact names, the same map.
 *   JOB_FIT     user    one person's profile against a job; kept per user, deleted with the account.
 * Drafts (CV highlights, cover letters, answers), search chat and CV reading are never cached: a person asks for a new
 * draft to get a different one, and those carry their own words.
 *
 * A hit spends no AI budget. An answer is stored only if the caller's check accepts it, so a malformed answer is never
 * replayed. Entries expire (JOBPILOT_AI_CACHE_DAYS, default 30) and a different model or prompt version is a new key.
 */
import { createHash } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import type { GenerationPurpose, GenerationRequest } from './text-generation.ts';

export const CACHEABLE: Partial<Record<GenerationPurpose, 'shared' | 'user'>> = { PAGE_KIND: 'shared', FIELD_MAP: 'shared', JOB_FIT: 'user' };
const MAX_ANSWER = 20_000;

export interface CachedQuestion {
  request: GenerationRequest;
  model: string;
  userId: string | null;
  /** Makes the call (budget check included). Null means no answer (e.g. out of budget): nothing is stored. */
  ask: () => Promise<string | null>;
  /** Throws if the answer is unusable; only accepted answers are stored. */
  check?: (text: string) => void;
}
export interface CachedAnswer { text: string | null; from: 'cache' | 'shared-call' | 'call' | 'no-cache' }

export interface AnswerCachePort { answer(question: CachedQuestion): Promise<CachedAnswer>; purgeExpired?(): Promise<number> }

/** No caching (no database, or in tests that count calls): every question is a call. */
export const NO_ANSWER_CACHE: AnswerCachePort = { answer: async (question) => ({ text: await question.ask(), from: 'no-cache' }) };

export class AnswerCache implements AnswerCachePort {
  readonly #database: DatabasePort;
  readonly #ttlMs: number;
  readonly #now: () => Date;
  readonly #inFlight = new Map<string, Promise<string | null>>();
  readonly stats = { hits: 0, sharedCalls: 0, calls: 0 };

  constructor(database: DatabasePort, options: { ttlDays?: number; now?: () => Date } = {}) {
    this.#database = database;
    this.#ttlMs = Math.max(1, options.ttlDays ?? 30) * 24 * 60 * 60_000;
    this.#now = options.now ?? (() => new Date());
  }

  /** The key: scope, model and the whole request, so a changed prompt, schema or model never reuses an old answer. */
  static key(request: GenerationRequest, model: string, userId: string | null): string | null {
    const scope = CACHEABLE[request.purpose];
    if (!scope || (scope === 'user' && !userId)) return null;
    return createHash('sha256').update(JSON.stringify([scope === 'user' ? userId : '*', model, request.purpose, request.promptVersion,
      request.systemInstruction, request.userContent, request.responseSchema, request.maxOutputTokens])).digest('hex');
  }

  async answer(question: CachedQuestion): Promise<CachedAnswer> {
    const key = AnswerCache.key(question.request, question.model, question.userId);
    if (!key) return { text: await question.ask(), from: 'no-cache' };
    const now = this.#now().toISOString();
    const stored = await this.#database.queryOne<{ answer: string }>('SELECT answer FROM ai_answer_cache WHERE cache_key = $1 AND expires_at > $2', [key, now]);
    if (stored) {
      this.stats.hits++;
      await this.#database.execute('UPDATE ai_answer_cache SET hits = hits + 1 WHERE cache_key = $1', [key]);
      return { text: stored.answer, from: 'cache' };
    }
    const running = this.#inFlight.get(key);
    if (running) { this.stats.sharedCalls++; return { text: await running, from: 'shared-call' }; }
    const call = (async () => {
      const text = await question.ask();
      if (text === null || text.length > MAX_ANSWER) return text;
      try { question.check?.(text); } catch { return text; } // the caller sees the same failure; it is not remembered
      const at = this.#now();
      await this.#database.execute(`INSERT INTO ai_answer_cache (cache_key, purpose, model, user_id, answer, created_at, expires_at, hits)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 0) ON CONFLICT (cache_key) DO UPDATE SET answer = excluded.answer, created_at = excluded.created_at, expires_at = excluded.expires_at`,
      [key, question.request.purpose, question.model, CACHEABLE[question.request.purpose] === 'user' ? question.userId : null, text, at.toISOString(), new Date(at.getTime() + this.#ttlMs).toISOString()]);
      return text;
    })();
    this.#inFlight.set(key, call);
    this.stats.calls++;
    try { return { text: await call, from: 'call' }; } finally { this.#inFlight.delete(key); }
  }

  /** Removes expired answers; the worker's hourly housekeeping calls it. */
  async purgeExpired(): Promise<number> {
    return (await this.#database.execute('DELETE FROM ai_answer_cache WHERE expires_at <= $1', [this.#now().toISOString()])).changes;
  }
}

export function answerCacheDays(env: Record<string, string | undefined> = process.env): number {
  const raw = env.JOBPILOT_AI_CACHE_DAYS?.trim();
  if (!raw) return 30;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error('JOBPILOT_AI_CACHE_DAYS must be a whole number of days from 1 to 365.');
  return days;
}

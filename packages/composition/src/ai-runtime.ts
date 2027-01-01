/**
 * The model connection for a running process, with the shared database budget (docs/operations/ai-budget.md).
 * Every runtime (API, worker scoring, form filling) builds its model through here, so they all count in one place.
 *
 * With JOBPILOT_OWN_AI_KEYS=true (docs/features/own-ai-key.md) the config also routes per user: a user who saved their
 * own key gets their provider and their own daily cap; everyone else gets the platform model and its shared budget.
 * Call sites resolve with aiFor(config, userId) and then use only the result.
 */
import { AnswerCache, answerCacheDays, NO_ANSWER_CACHE, type AnswerCachePort } from '../../generation/src/answer-cache.ts';
import {
  aiLimitsFromEnv, DailyCallBudget, generatorFromEnv, GenerationUnavailableError,
  type GenerationRequest, type GenerationResponse, type GeneratorConfig, type TextGenerationPort,
} from '../../generation/src/text-generation.ts';
import { DatabaseCallBudget } from '../../persistence/src/ai-call-budget.ts';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import {
  OWN_AI_TIMEOUT_MS, OwnAiKeyService, OwnKeyCallBudget, ownAiOptionsFromEnv, RejectionWatchingGenerator,
} from '../../own-ai/src/own-ai-service.ts';

export function aiFromEnv(store: DatabasePort, env: Record<string, string | undefined> = process.env,
  ownKeys: OwnAiKeyService = new OwnAiKeyService(store, ownAiOptionsFromEnv(env))): GeneratorConfig | null {
  const platform = generatorFromEnv(env, { budget: new DatabaseCallBudget(store, aiLimitsFromEnv(env)) });
  return ownKeys.enabled ? withOwnKeys(platform, store, ownKeys) : platform;
}

/** Stands in for the platform model when only own keys are configured. Never called: aiFor() routes around it. */
const NO_PLATFORM_MODEL: TextGenerationPort = {
  model: 'none',
  async generate(_request: GenerationRequest, _signal: AbortSignal): Promise<GenerationResponse> {
    throw new GenerationUnavailableError('NOT_CONFIGURED', 'No platform AI model is configured.');
  },
};

/** The user's own key as a ready config, or null without a working one. Never the platform model. */
export async function ownKeyConfig(store: DatabasePort, ownKeys: OwnAiKeyService, userId: string): Promise<GeneratorConfig | null> {
  const settings = await ownKeys.activeSettings(userId);
  return settings && {
    generator: new RejectionWatchingGenerator(ownKeys.generator(settings), () => ownKeys.markRejected(userId)),
    budget: new OwnKeyCallBudget(store, userId, ownKeys.dailyCalls),
    timeoutMs: OWN_AI_TIMEOUT_MS,
  };
}

/**
 * Adds per-user routing to the platform config. The result is never null, so features that check "is AI configured"
 * stay on for users with their own key even when the operator runs no platform model.
 *
 * No cache: each call reads one row by primary key and decrypts it (microseconds next to a model call of seconds), so
 * saving, removing or a rejected key takes effect at once in every process, the API and the worker alike.
 */
export function withOwnKeys(platform: GeneratorConfig | null, store: DatabasePort, ownKeys: OwnAiKeyService): GeneratorConfig {
  async function forUser(userId: string | null): Promise<GeneratorConfig | null> {
    return (userId && await ownKeyConfig(store, ownKeys, userId)) || platform;
  }
  const base = platform ?? { generator: NO_PLATFORM_MODEL, budget: new DailyCallBudget(0), timeoutMs: OWN_AI_TIMEOUT_MS };
  return { generator: base.generator, budget: base.budget, timeoutMs: base.timeoutMs, forUser };
}

/**
 * One answer cache per process over the shared database (docs/features/ai-answer-cache.md), so every runtime in it
 * (scoring, page checks, field maps) reuses the same remembered answers. JOBPILOT_AI_CACHE=off turns it off.
 */
const answerCaches = new WeakMap<DatabasePort, AnswerCachePort>();
export function answerCacheFor(store: DatabasePort, env: Record<string, string | undefined> = process.env): AnswerCachePort {
  if (env.JOBPILOT_AI_CACHE?.trim().toLowerCase() === 'off') return NO_ANSWER_CACHE;
  let cache = answerCaches.get(store);
  if (!cache) answerCaches.set(store, cache = new AnswerCache(store, { ttlDays: answerCacheDays(env) }));
  return cache;
}

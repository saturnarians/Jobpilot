/**
 * The model connection for a running process, with the shared database budget (docs/operations/ai-budget.md).
 * Every runtime (API, worker scoring, form filling) builds its model through here, so they all count in one place.
 */
import { aiLimitsFromEnv, generatorFromEnv, type GeneratorConfig } from '../../generation/src/text-generation.ts';
import { DatabaseCallBudget } from '../../persistence/src/ai-call-budget.ts';
import type { DatabasePort } from '../../persistence/src/database-port.ts';

export function aiFromEnv(store: DatabasePort, env: Record<string, string | undefined> = process.env): GeneratorConfig | null {
  return generatorFromEnv(env, { budget: new DatabaseCallBudget(store, aiLimitsFromEnv(env)) });
}

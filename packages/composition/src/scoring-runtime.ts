/**
 * Builds the scoring service the same way for the API, the worker and the admin CLI.
 * AI scoring uses the configured model (JOBPILOT_LLM_*, docs/llm-strategy.md); without one, scores are rules-only estimates.
 */
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { ApiPersistence } from '../../persistence/src/api-persistence.ts';
import type { ResumeService } from '../../resume/src/resume-service.ts';
import { generatorFromEnv, type GeneratorConfig } from '../../generation/src/text-generation.ts';
import { ScoringService } from '../../scoring/src/scoring-service.ts';

export function readAiScoresPerDay(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.JOBPILOT_AI_SCORES_PER_USER_PER_DAY;
  if (raw === undefined || raw === '') return 50;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 1000) throw new Error('JOBPILOT_AI_SCORES_PER_USER_PER_DAY must be a whole number from 0 to 1000.');
  return value;
}

export function createScoringService(store: DatabasePort, resumes: Pick<ResumeService, 'get'>, generation: GeneratorConfig | null = generatorFromEnv(),
  env: NodeJS.ProcessEnv = process.env): ScoringService {
  const perDay = readAiScoresPerDay(env);
  return new ScoringService(store, { persistence: new ApiPersistence(store), resumes, generation: perDay > 0 ? generation : null, aiPerUserPerDay: perDay });
}

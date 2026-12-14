/**
 * One user's step chooser (docs/features/step-chooser.md). It runs only on the key the user saved under "Your own AI
 * key", never on the platform model. Without a key, or with the "Step chooser" agent off, the fixed rules decide.
 */
import { agentAllowedSql, recordAgentRun } from '../../agents/src/agent-service.ts';
import type { GeneratorConfig } from '../../generation/src/text-generation.ts';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { askForStep, type StepChooser } from './decision-model.ts';

export const PICKS_PER_DAY = 50;

/** The user's chooser for one fill, or undefined when the fixed rules are all there is. The chooser never throws. */
export async function stepChooserFor(database: DatabasePort, ownKey: (userId: string) => Promise<GeneratorConfig | null>,
  userId: string, tenantId: string): Promise<StepChooser | undefined> {
  if (!await database.queryOne(`SELECT 1 AS ok FROM users u WHERE u.id=$1 AND u.tenant_id=$2 AND ${agentAllowedSql('navigator', 'u.id')}`, [userId, tenantId])) return undefined;
  if (!await ownKey(userId)) return undefined;
  return async (question) => {
    try {
      // Looked up again for each pick, so a key removed or refused during the fill is not used.
      const ai = await ownKey(userId);
      if (!ai || !await database.consumeRateLimit(`step-pick:${tenantId}:${userId}`, PICKS_PER_DAY, 86_400_000)) return null;
      if (await ai.budget.consume({ purpose: 'STEP_CHOICE', userId }) !== 'OK') return null;
      const picked = await askForStep(question, ai.generator);
      await recordAgentRun(database, 'navigator', userId, picked === null ? 'Found no clear next step on a form' : 'Chose the next step on a form');
      return picked;
    } catch { return null; }
  };
}

/**
 * Each user's own key for a decision model (docs/features/step-chooser.md). Encrypted with the data key and bound to its
 * owner; nothing here returns a stored key. Without a key, or with the "Step chooser" agent off, the fixed rules decide.
 */
import { agentAllowedSql, recordAgentRun } from '../../agents/src/agent-service.ts';
import { GenerationUnavailableError } from '../../generation/src/text-generation.ts';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import type { SecretBox } from '../../security/src/secret-box.ts';
import { createDecisionModel, DECISION_SERVICES, type DecisionServiceId, type StepChooser } from './decision-model.ts';

export const PICKS_PER_DAY = 50;
const aad = (userId: string, tenantId: string) => `decision-key:${userId}:${tenantId}`;

export class DecisionKeyError extends Error {}
export interface DecisionKeyStatus {
  /** False when the server has no data encryption key, so no key can be stored. */
  available: boolean;
  services: typeof DECISION_SERVICES;
  saved: { service: string; model: string; last4: string; readable: boolean; updatedAt: string } | null;
}
interface KeyRow { service: DecisionServiceId; model: string; sealed: string; last4: string; updatedAt: string }
const COLUMNS = 'service,model,sealed_key AS sealed,key_last4 AS last4,updated_at AS "updatedAt"';

export class DecisionKeyService {
  private readonly database: DatabasePort;
  private readonly box: SecretBox | null;
  private readonly fetchImpl: typeof fetch;
  constructor(database: DatabasePort, box: SecretBox | null, fetchImpl: typeof fetch = fetch) { this.database = database; this.box = box; this.fetchImpl = fetchImpl; }

  private open(row: KeyRow, userId: string, tenantId: string): string | null {
    // Null without the data key, or with one that was rotated out.
    try { return this.box?.decrypt(row.sealed, aad(userId, tenantId)) ?? null; } catch { return null; }
  }

  async status(userId: string, tenantId: string): Promise<DecisionKeyStatus> {
    const row = await this.database.queryOne<KeyRow>(`SELECT ${COLUMNS} FROM decision_keys WHERE user_id=$1 AND tenant_id=$2`, [userId, tenantId]);
    return { available: this.box !== null, services: DECISION_SERVICES,
      saved: row ? { service: row.service, model: row.model, last4: row.last4, readable: this.open(row, userId, tenantId) !== null, updatedAt: row.updatedAt } : null };
  }

  /** Asks the service one made-up question with the key, and saves the key only if the service answers. */
  async save(userId: string, tenantId: string, body: Record<string, unknown>): Promise<void> {
    if (!this.box) throw new DecisionKeyError('Keys are stored encrypted. The operator must set JOBPILOT_DATA_ENCRYPTION_KEY first.');
    const service = DECISION_SERVICES.find((item) => item.id === body.service);
    if (!service) throw new DecisionKeyError('Choose a service.');
    const key = typeof body.key === 'string' ? body.key.trim() : '';
    if (!/^[\x21-\x7e]{16,300}$/.test(key)) throw new DecisionKeyError('Paste the whole key, without spaces.');
    const model = (typeof body.model === 'string' ? body.model.trim() : '') || service.defaultModel;
    if (!/^[a-z0-9._-]{1,100}$/i.test(model)) throw new DecisionKeyError('The model name has unexpected characters.');
    try {
      await createDecisionModel({ service: service.id, apiKey: key, model, fetchImpl: this.fetchImpl })(
        { goal: 'next', heading: 'Your details', options: ['Continue to questions', 'Read our blog'], questions: ['Full name', 'Email'] });
    } catch (error) {
      const status = error instanceof GenerationUnavailableError ? error.message.match(/HTTP (\d{3})/)?.[1] : null;
      throw new DecisionKeyError(status
        ? `${service.name} refused the test (HTTP ${status}). Check the key, the model name and your credit there. Nothing was saved.`
        : `${service.name} did not give a usable answer. Try again in a minute. Nothing was saved.`);
    }
    await this.database.execute(`INSERT INTO decision_keys(user_id,tenant_id,service,model,sealed_key,key_last4,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(user_id) DO UPDATE SET service=excluded.service,model=excluded.model,sealed_key=excluded.sealed_key,key_last4=excluded.key_last4,updated_at=excluded.updated_at`,
      [userId, tenantId, service.id, model, this.box.encrypt(key, aad(userId, tenantId)), key.slice(-4), new Date().toISOString()]);
  }

  async remove(userId: string, tenantId: string): Promise<void> {
    await this.database.execute('DELETE FROM decision_keys WHERE user_id=$1 AND tenant_id=$2', [userId, tenantId]);
  }

  /** The user's chooser for one fill, or undefined when the fixed rules are all there is. It never throws. */
  async chooserFor(userId: string, tenantId: string): Promise<StepChooser | undefined> {
    const row = await this.database.queryOne<KeyRow>(`SELECT ${COLUMNS} FROM decision_keys WHERE user_id=$1 AND tenant_id=$2 AND ${agentAllowedSql('navigator', 'user_id')}`, [userId, tenantId]);
    const apiKey = row && this.open(row, userId, tenantId);
    if (!row || !apiKey) return undefined;
    const choose = createDecisionModel({ service: row.service, apiKey, model: row.model, fetchImpl: this.fetchImpl });
    return async (question) => {
      try {
        if (!await this.database.consumeRateLimit(`step-pick:${tenantId}:${userId}`, PICKS_PER_DAY, 86_400_000)) return null;
        const picked = await choose(question);
        await recordAgentRun(this.database, 'navigator', userId, picked === null ? 'Found no clear next step on a form' : 'Chose the next step on a form');
        return picked;
      } catch { return null; }
    };
  }
}

/** Re-encrypts every stored key with the box's current data key; see rotateAnswerEncryption. */
export async function rotateDecisionKeys(database: DatabasePort, box: SecretBox, options: { dryRun?: boolean } = {}) {
  const rows = await database.query<{ userId: string; tenantId: string; sealed: string }>('SELECT user_id AS "userId",tenant_id AS "tenantId",sealed_key AS sealed FROM decision_keys');
  const report = { total: rows.length, alreadyCurrent: 0, rotated: 0, unreadable: 0 };
  for (const row of rows) {
    let plain: string;
    try { plain = box.decrypt(row.sealed, aad(row.userId, row.tenantId)); } catch { report.unreadable += 1; continue; }
    if (!box.needsRotation(row.sealed)) { report.alreadyCurrent += 1; continue; }
    if (!options.dryRun && !(await database.execute('UPDATE decision_keys SET sealed_key=$1 WHERE user_id=$2 AND sealed_key=$3',
      [box.encrypt(plain, aad(row.userId, row.tenantId)), row.userId, row.sealed])).changes) continue; // changed meanwhile; the next run picks it up
    report.rotated += 1;
  }
  return report;
}

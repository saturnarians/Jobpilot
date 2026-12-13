/**
 * Answers the user saved for reuse on later application forms (autopilot; used only when its flags are on).
 * Category answers (work authorization, sponsorship, salary, EEO…) are sensitive and stored encrypted;
 * saving one requires JOBPILOT_DATA_ENCRYPTION_KEY. The same goes for an answer to one sensitive question.
 */
import { randomUUID } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { ANSWER_CATEGORIES, categorizeQuestion, normalizeQuestion, type AnswerCategory, type SavedAnswer } from './answers.ts';
import { SENSITIVE_QUESTION } from '../../matching/src/matching.ts';
import { SecretBox } from '../../security/src/secret-box.ts';

export interface StoredAnswer { id: string; question: string | null; category: AnswerCategory | null; answer: string; updatedAt: string }
/** What an encrypted answer is bound to: its category, or the one question it answers. */
const purpose = (row: { category: string | null; question: string | null }) => row.category ?? `question:${row.question}`;
export const answerAad = (userId: string, tenantId: string, category: string) => `application-answer:${userId}:${tenantId}:${category}`;

export class AnswerError extends Error {
  readonly code: 'VALIDATION' | 'NOT_FOUND';
  constructor(message: string, code: AnswerError['code']) { super(message); this.code = code; this.name = 'AnswerError'; }
}
const MAX_ANSWERS = 200;

export class ApplicationAnswersService {
  private readonly database: DatabasePort;
  private readonly box: SecretBox | null;
  constructor(database: DatabasePort, box: SecretBox | null = null) { this.database = database; this.box = box; }

  private aad(userId: string, tenantId: string, category: string): string { return answerAad(userId, tenantId, category); }

  async list(userId: string, tenantId: string): Promise<StoredAnswer[]> {
    const rows = await this.database.query<StoredAnswer>(`SELECT id,question,category,answer,updated_at AS "updatedAt" FROM application_answers
      WHERE user_id=$1 AND tenant_id=$2 ORDER BY category IS NULL, category, question`, [userId, tenantId]);
    return rows.flatMap((row) => {
      if (!SecretBox.isEncrypted(row.answer)) return [row];
      // Without the key (or with a rotated-out key) encrypted answers are unreadable and therefore not used.
      if (!this.box) return [];
      try { return [{ ...row, answer: this.box.decrypt(row.answer, this.aad(userId, tenantId, purpose(row))) }]; } catch { return []; }
    });
  }

  async forPlanning(userId: string, tenantId: string): Promise<SavedAnswer[]> {
    return (await this.list(userId, tenantId)).map(({ question, category, answer }) => ({ question, category, answer }));
  }

  /** Saves one answer: either `{ question, answer }` or `{ category, answer }`. Replaces an existing one for the same key. */
  async save(userId: string, tenantId: string, body: Record<string, unknown>): Promise<StoredAnswer> {
    const answer = typeof body.answer === 'string' ? body.answer.trim() : '';
    if (!answer || answer.length > 2000) throw new AnswerError('Enter an answer of up to 2000 characters.', 'VALIDATION');
    const category = typeof body.category === 'string' ? body.category : null;
    const question = typeof body.question === 'string' ? normalizeQuestion(body.question) : null;
    if ((category === null) === (question === null)) throw new AnswerError('Provide either a question or a category, not both.', 'VALIDATION');
    if (category !== null && !ANSWER_CATEGORIES.includes(category as AnswerCategory)) throw new AnswerError('Unknown answer category.', 'VALIDATION');
    if (question !== null && question.length < 10) throw new AnswerError('The question must be at least 10 characters.', 'VALIDATION');
    const sensitive = category !== null || categorizeQuestion(question!) !== null || SENSITIVE_QUESTION.test(question!);
    if (sensitive && !this.box) throw new AnswerError('Sensitive answers are stored encrypted; set JOBPILOT_DATA_ENCRYPTION_KEY on the server first.', 'VALIDATION');
    const stored = sensitive ? this.box!.encrypt(answer, this.aad(userId, tenantId, purpose({ category, question }))) : answer;
    const now = new Date().toISOString();
    const id = await this.database.transaction(async (tx) => {
      const existing = await tx.queryOne<{ id: string }>(`SELECT id FROM application_answers WHERE user_id=$1 AND tenant_id=$2 AND ${category ? 'category=$3' : 'question=$3'}`,
        [userId, tenantId, category ?? question]);
      if (existing) {
        await tx.execute('UPDATE application_answers SET answer=$1,updated_at=$2 WHERE id=$3', [stored, now, existing.id]);
        return existing.id;
      } else {
        const count = await tx.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM application_answers WHERE user_id=$1 AND tenant_id=$2', [userId, tenantId]);
        if (Number(count?.n ?? 0) >= MAX_ANSWERS) throw new AnswerError(`You can save up to ${MAX_ANSWERS} answers.`, 'VALIDATION');
        const newId = randomUUID();
        await tx.execute(`INSERT INTO application_answers(id,user_id,tenant_id,question,category,answer,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7)`,
          [newId, userId, tenantId, question, category, stored, now]);
        return newId;
      }
    });
    return { id, question, category: category as AnswerCategory | null, answer, updatedAt: now };
  }

  async delete(userId: string, tenantId: string, id: string): Promise<void> {
    const result = await this.database.execute('DELETE FROM application_answers WHERE id=$1 AND user_id=$2 AND tenant_id=$3', [id, userId, tenantId]);
    if (!result.changes) throw new AnswerError('Answer not found.', 'NOT_FOUND');
  }
}

/**
 * Re-encrypts every sensitive answer with the box's current key (rotation step 3 in
 * docs/operations/encryption-keys.md). Each row is updated only if it still holds the value that was read.
 * Rows no loaded key can decrypt are counted, never changed or deleted.
 */
export async function rotateAnswerEncryption(database: DatabasePort, box: SecretBox, options: { dryRun?: boolean } = {}) {
  const rows = await database.query<{ id: string; userId: string; tenantId: string; category: string | null; question: string | null; answer: string }>(
    "SELECT id,user_id AS \"userId\",tenant_id AS \"tenantId\",category,question,answer FROM application_answers WHERE category IS NOT NULL OR answer LIKE 'enc:%'");
  const report = { total: rows.length, alreadyCurrent: 0, rotated: 0, unreadable: 0, plaintext: 0 };
  for (const row of rows) {
    if (!SecretBox.isEncrypted(row.answer)) { report.plaintext += 1; continue; }
    const aad = answerAad(row.userId, row.tenantId, purpose(row));
    let plain: string;
    try { plain = box.decrypt(row.answer, aad); } catch { report.unreadable += 1; continue; }
    if (!box.needsRotation(row.answer)) { report.alreadyCurrent += 1; continue; }
    if (!options.dryRun) {
      const updated = await database.execute('UPDATE application_answers SET answer=$1 WHERE id=$2 AND answer=$3', [box.encrypt(plain, aad), row.id, row.answer]);
      if (!updated.changes) continue; // changed concurrently; the next run picks it up
    }
    report.rotated += 1;
  }
  return report;
}

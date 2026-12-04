/** Answers the user saved for reuse on later application forms (autopilot; used only when its flags are on). */
import { randomUUID } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { ANSWER_CATEGORIES, normalizeQuestion, type AnswerCategory, type SavedAnswer } from './autopilot.ts';

export interface StoredAnswer { id: string; question: string | null; category: AnswerCategory | null; answer: string; updatedAt: string }
export class AnswerError extends Error {
  readonly code: 'VALIDATION' | 'NOT_FOUND';
  constructor(message: string, code: AnswerError['code']) { super(message); this.code = code; this.name = 'AnswerError'; }
}
const MAX_ANSWERS = 200;

export class ApplicationAnswersService {
  private readonly database: DatabasePort;
  constructor(database: DatabasePort) { this.database = database; }

  async list(userId: string, tenantId: string): Promise<StoredAnswer[]> {
    return this.database.query<StoredAnswer>(`SELECT id,question,category,answer,updated_at AS "updatedAt" FROM application_answers
      WHERE user_id=$1 AND tenant_id=$2 ORDER BY category IS NULL, category, question`, [userId, tenantId]);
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
    const now = new Date().toISOString();
    return this.database.transaction(async (tx) => {
      const existing = await tx.queryOne<{ id: string }>(`SELECT id FROM application_answers WHERE user_id=$1 AND tenant_id=$2 AND ${category ? 'category=$3' : 'question=$3'}`,
        [userId, tenantId, category ?? question]);
      if (existing) {
        await tx.execute('UPDATE application_answers SET answer=$1,updated_at=$2 WHERE id=$3', [answer, now, existing.id]);
      } else {
        const count = await tx.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM application_answers WHERE user_id=$1 AND tenant_id=$2', [userId, tenantId]);
        if (Number(count?.n ?? 0) >= MAX_ANSWERS) throw new AnswerError(`You can save up to ${MAX_ANSWERS} answers.`, 'VALIDATION');
        await tx.execute(`INSERT INTO application_answers(id,user_id,tenant_id,question,category,answer,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7)`,
          [randomUUID(), userId, tenantId, question, category, answer, now]);
      }
      const row = await tx.queryOne<StoredAnswer>(`SELECT id,question,category,answer,updated_at AS "updatedAt" FROM application_answers
        WHERE user_id=$1 AND tenant_id=$2 AND ${category ? 'category=$3' : 'question=$3'}`, [userId, tenantId, category ?? question]);
      return row!;
    });
  }

  async delete(userId: string, tenantId: string, id: string): Promise<void> {
    const result = await this.database.execute('DELETE FROM application_answers WHERE id=$1 AND user_id=$2 AND tenant_id=$3', [id, userId, tenantId]);
    if (!result.changes) throw new AnswerError('Answer not found.', 'NOT_FOUND');
  }
}

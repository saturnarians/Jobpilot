/**
 * Form-fill accuracy (docs/features/fill-accuracy.md).
 *
 * "Filled and checked" only proves a value stuck in a field, not that it was the right field. The real measure is
 * the user's review: after looking at a filled form they mark any filled field that was wrong. Accuracy is computed
 * over reviewed runs only, so unreviewed runs can never make the number look better than it is.
 *
 * Users see their own numbers. Operators see totals by portal, and by employer site only when at least
 * MIN_USERS_PER_SITE different users filled forms there, with no user ids and no field values anywhere.
 */
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import type { StoredFieldReport } from './prefill-service.ts';

export const MIN_USERS_PER_SITE = 3;
const WITH_FIELDS = ['READY_FOR_REVIEW', 'NEEDS_USER_INPUT', 'SUBMITTED', 'SUBMISSION_UNKNOWN'];

export interface AccuracyRun { adapterId: string; formUrl: string; status: string; fields: StoredFieldReport[]; wrong: number[] | null }

export interface AccuracyStats {
  runs: number; blocked: number; failed: number; reviewedRuns: number;
  /** Fields that needed something: filled by JobPilot, or left for the user. Skipped optional fields are not counted. */
  answerable: number; filledAndChecked: number; didNotStick: number; leftForYou: number; requiredLeftForYou: number;
  /** Over reviewed runs only. */
  reviewedFilled: number; markedWrong: number; aiFilled: number; aiReviewed: number; aiMarkedWrong: number;
  /** filledAndChecked / answerable: how much of the form JobPilot did. */
  coverage: number | null;
  /** (reviewedFilled - markedWrong) / reviewedFilled: how often a filled field was right. Null until something is reviewed. */
  accuracy: number | null;
  aiAccuracy: number | null;
}

const ratio = (part: number, whole: number) => whole ? Math.round((part / whole) * 1000) / 1000 : null;

export function summarize(runs: AccuracyRun[]): AccuracyStats {
  const stats = { runs: runs.length, blocked: 0, failed: 0, reviewedRuns: 0, answerable: 0, filledAndChecked: 0, didNotStick: 0, leftForYou: 0,
    requiredLeftForYou: 0, reviewedFilled: 0, markedWrong: 0, aiFilled: 0, aiReviewed: 0, aiMarkedWrong: 0 };
  for (const run of runs) {
    if (run.status === 'BLOCKED') stats.blocked++;
    if (run.status === 'FAILED') stats.failed++;
    if (!WITH_FIELDS.includes(run.status)) continue;
    const wrong = new Set(run.wrong ?? []);
    if (run.wrong) stats.reviewedRuns++;
    run.fields.forEach((field, index) => {
      const checked = field.filled && field.verified;
      if (field.filled && !field.verified) stats.didNotStick++;
      if (checked) stats.filledAndChecked++;
      if (field.status === 'NEEDS_USER_INPUT' && !field.filled) { stats.leftForYou++; if (field.required) stats.requiredLeftForYou++; }
      if (checked || (field.status === 'NEEDS_USER_INPUT')) stats.answerable++;
      if (checked && field.locatedByAi) stats.aiFilled++;
      if (checked && run.wrong) {
        stats.reviewedFilled++;
        if (field.locatedByAi) stats.aiReviewed++;
        if (wrong.has(index)) { stats.markedWrong++; if (field.locatedByAi) stats.aiMarkedWrong++; }
      }
    });
  }
  return { ...stats, coverage: ratio(stats.filledAndChecked, stats.answerable),
    accuracy: ratio(stats.reviewedFilled - stats.markedWrong, stats.reviewedFilled), aiAccuracy: ratio(stats.aiReviewed - stats.aiMarkedWrong, stats.aiReviewed) };
}

export const portalOf = (adapterId: string) => adapterId.replace(/-rehearsal$/, '');
export function siteOf(formUrl: string): string { try { return new URL(formUrl).hostname; } catch { return 'unknown'; } }

export class FillReviewError extends Error {
  readonly code: 'NOT_FOUND' | 'VALIDATION' | 'CONFLICT';
  constructor(code: FillReviewError['code'], message: string) { super(message); this.code = code; this.name = 'FillReviewError'; }
}

type Row = { id: string; userId: string; adapterId: string; formUrl: string; status: string; reportJson: string | null; wrongJson: string | null };

export class FillAccuracyService {
  private readonly database: DatabasePort;
  private readonly now: () => Date;

  constructor(database: DatabasePort, now: () => Date = () => new Date()) {
    this.database = database;
    this.now = now;
  }

  /** Records the user's review of one run: which filled fields (by position in the report) were wrong. Re-reviewing replaces it. */
  async review(userId: string, tenantId: string, sessionId: string, rehearsalId: string, wrongFields: unknown): Promise<{ wrongFields: number[] }> {
    const run = await this.database.queryOne<{ status: string; reportJson: string | null }>(`SELECT status, report_json AS "reportJson" FROM prefill_rehearsals
      WHERE id = $1 AND session_id = $2 AND user_id = $3 AND tenant_id = $4`, [rehearsalId, sessionId, userId, tenantId]);
    if (!run) throw new FillReviewError('NOT_FOUND', 'Form fill not found.');
    if (!WITH_FIELDS.includes(run.status)) throw new FillReviewError('CONFLICT', 'Only a finished form fill can be reviewed.');
    const fields = run.reportJson ? JSON.parse(run.reportJson) as StoredFieldReport[] : [];
    if (!Array.isArray(wrongFields) || wrongFields.length > 200) throw new FillReviewError('VALIDATION', 'wrongFields must be a list of field positions.');
    const unique = [...new Set(wrongFields)].sort((a, b) => Number(a) - Number(b));
    for (const index of unique) {
      if (typeof index !== 'number' || !Number.isInteger(index) || !fields[index]?.filled) {
        throw new FillReviewError('VALIDATION', 'Only fields JobPilot filled can be marked wrong.');
      }
    }
    const now = this.now().toISOString();
    await this.database.execute(`INSERT INTO prefill_reviews (rehearsal_id, user_id, tenant_id, wrong_fields_json, reviewed_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)
      ON CONFLICT (rehearsal_id) DO UPDATE SET wrong_fields_json = excluded.wrong_fields_json, updated_at = excluded.updated_at`,
      [rehearsalId, userId, tenantId, JSON.stringify(unique), now]);
    return { wrongFields: unique as number[] };
  }

  async reviewFor(userId: string, tenantId: string, rehearsalId: string): Promise<number[] | null> {
    const row = await this.database.queryOne<{ wrongJson: string }>(`SELECT wrong_fields_json AS "wrongJson" FROM prefill_reviews
      WHERE rehearsal_id = $1 AND user_id = $2 AND tenant_id = $3`, [rehearsalId, userId, tenantId]);
    return row ? JSON.parse(row.wrongJson) as number[] : null;
  }

  private async runs(since: string, owner?: { userId: string; tenantId: string }): Promise<Array<AccuracyRun & { userId: string }>> {
    const rows = await this.database.query<Row>(`SELECT p.id, p.user_id AS "userId", p.adapter_id AS "adapterId", p.form_url AS "formUrl", p.status,
        p.report_json AS "reportJson", r.wrong_fields_json AS "wrongJson"
      FROM prefill_rehearsals p LEFT JOIN prefill_reviews r ON r.rehearsal_id = p.id
      WHERE p.created_at >= $1 AND p.status NOT IN ('QUEUED', 'RUNNING') ${owner ? 'AND p.user_id = $2 AND p.tenant_id = $3' : ''}
      ORDER BY p.created_at DESC LIMIT 20000`, owner ? [since, owner.userId, owner.tenantId] : [since]);
    return rows.map((row) => ({ userId: row.userId, adapterId: row.adapterId, formUrl: row.formUrl, status: row.status,
      fields: row.reportJson ? JSON.parse(row.reportJson) as StoredFieldReport[] : [], wrong: row.wrongJson ? JSON.parse(row.wrongJson) as number[] : null }));
  }

  private since(days: number): string {
    const bounded = Math.max(1, Math.min(365, Math.trunc(days) || 30));
    return new Date(this.now().getTime() - bounded * 86_400_000).toISOString();
  }

  /** The user's own numbers: overall, by portal and by employer site. */
  async forUser(userId: string, tenantId: string, days = 30) {
    const runs = await this.runs(this.since(days), { userId, tenantId });
    const group = (key: (run: AccuracyRun) => string) => [...groupBy(runs, key)].map(([name, items]) => ({ name, ...summarize(items) }))
      .sort((a, b) => b.runs - a.runs);
    return { days, total: summarize(runs), byPortal: group((run) => portalOf(run.adapterId)), bySite: group((run) => siteOf(run.formUrl)) };
  }

  /**
   * Totals across all users for operators. No user ids or values. A site appears only when at least
   * MIN_USERS_PER_SITE different users filled forms there; smaller sites are folded into "other sites".
   */
  async forOperators(days = 30) {
    const runs = await this.runs(this.since(days));
    const sites = [...groupBy(runs, (run) => siteOf(run.formUrl))];
    const shown = sites.filter(([, items]) => new Set(items.map((item) => item.userId)).size >= MIN_USERS_PER_SITE);
    const folded = sites.filter(([, items]) => new Set(items.map((item) => item.userId)).size < MIN_USERS_PER_SITE).flatMap(([, items]) => items);
    return {
      days, users: new Set(runs.map((run) => run.userId)).size, total: summarize(runs),
      byPortal: [...groupBy(runs, (run) => portalOf(run.adapterId))].map(([name, items]) => ({ name, ...summarize(items) })).sort((a, b) => b.runs - a.runs),
      bySite: [...shown.map(([name, items]) => ({ name, ...summarize(items) })).sort((a, b) => b.runs - a.runs),
        ...(folded.length ? [{ name: `other sites (fewer than ${MIN_USERS_PER_SITE} users each)`, ...summarize(folded) }] : [])],
    };
  }
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) { const name = key(item); map.set(name, [...(map.get(name) ?? []), item]); }
  return map;
}

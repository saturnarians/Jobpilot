/**
 * Pasted links become job sources (docs/features/job-sources.md → "Sources suggested by pasted links").
 *
 * The API records the board behind a link a user pasted; the collector (services/collector/jobpilot_collector/
 * suggestions.py) checks it through the provider's public feed and collects it for everyone when it has jobs.
 * Sites without a known board, and providers without documented terms, wait for an operator.
 *
 * Privacy: only the board or host is stored, never who pasted it. Suggesting never fails the user's request.
 */
import { boardFromJobUrl } from '../../contracts/src/job-board-link.ts';
import type { DatabasePort } from './database-port.ts';

export const SUGGESTION_STATUSES = ['PENDING_CHECK', 'APPROVED', 'NEEDS_REVIEW', 'ADDED', 'ALREADY_LISTED', 'EMPTY', 'NOT_FOUND', 'FAILED', 'REJECTED'] as const;
export type SuggestionStatus = typeof SUGGESTION_STATUSES[number];

/** What happened to one pasted link. */
export type SuggestOutcome = 'SUGGESTED' | 'ALREADY_LISTED' | 'SEEN_BEFORE' | 'EXCLUDED' | 'INVALID' | 'FULL';

export interface SourceSuggestion {
  key: string;
  provider: string | null;
  board: string | null;
  region: string | null;
  host: string;
  status: SuggestionStatus;
  timesSuggested: number;
  jobsFound: number | null;
  sourceId: string | null;
  firstSuggestedAt: string;
  lastSuggestedAt: string;
  checkedAt: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  note: string | null;
}

export class SuggestionError extends Error {}

const COLUMNS = `key, provider, board, region, host, status, times_suggested AS "timesSuggested", jobs_found AS "jobsFound",
  source_id AS "sourceId", first_suggested_at AS "firstSuggestedAt", last_suggested_at AS "lastSuggestedAt",
  checked_at AS "checkedAt", decided_at AS "decidedAt", decided_by AS "decidedBy", note`;

function toSuggestion(row: SourceSuggestion): SourceSuggestion {
  return { ...row, timesSuggested: Number(row.timesSuggested), jobsFound: row.jobsFound === null ? null : Number(row.jobsFound) };
}

/** Most rows kept; past this only existing rows are counted again. Stops a flood of made-up links filling the table. */
export const MAX_SUGGESTIONS = 5_000;
/** A board the provider said did not exist is checked again if someone pastes it after this long. */
const RECHECK_AFTER_DAYS = 30;

export class SourceSuggestions {
  readonly #database: DatabasePort;
  readonly #now: () => Date;

  constructor(database: DatabasePort, now: () => Date = () => new Date()) {
    this.#database = database; this.#now = now;
  }

  /** Records the board behind a pasted job link. */
  async suggest(sourceUrl: string): Promise<SuggestOutcome> {
    const link = boardFromJobUrl(sourceUrl);
    if (link.kind === 'INVALID' || link.kind === 'EXCLUDED') return link.kind;
    const now = this.#now().toISOString();
    const recheckBefore = new Date(this.#now().getTime() - RECHECK_AFTER_DAYS * 86_400_000).toISOString();
    return this.#database.transaction(async (tx) => {
      if (link.kind === 'BOARD') {
        const listed = await tx.queryOne('SELECT id FROM job_sources WHERE lower(id)=lower($1)', [`${link.provider}-${link.board}`]);
        if (listed) return 'ALREADY_LISTED';
      }
      const existing = await tx.queryOne<{ status: SuggestionStatus; checkedAt: string | null }>(
        'SELECT status, checked_at AS "checkedAt" FROM job_source_suggestions WHERE key=$1', [link.key]);
      if (existing) {
        // A board that was missing or kept failing gets another check if people still paste it a month later.
        const recheck = (existing.status === 'NOT_FOUND' || existing.status === 'FAILED') && (existing.checkedAt ?? '') < recheckBefore;
        await tx.execute(`UPDATE job_source_suggestions SET times_suggested=times_suggested+1, last_suggested_at=$2,
          status=CASE WHEN $3 THEN 'PENDING_CHECK' ELSE status END,
          attempts=CASE WHEN $3 THEN 0 ELSE attempts END,
          next_check_at=CASE WHEN $3 THEN $2 ELSE next_check_at END WHERE key=$1`, [link.key, now, recheck ? 1 : 0]);
        return 'SEEN_BEFORE';
      }
      const count = await tx.queryOne<{ total: number }>('SELECT COUNT(*) AS total FROM job_source_suggestions');
      if (Number(count?.total ?? 0) >= MAX_SUGGESTIONS) return 'FULL';
      const board = link.kind === 'BOARD' ? link : null;
      await tx.execute(`INSERT INTO job_source_suggestions (key,provider,board,region,host,status,first_suggested_at,last_suggested_at,next_check_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8)`,
        [link.key, board?.provider ?? null, board?.board ?? null, board?.region ?? null, link.host,
          board ? 'PENDING_CHECK' : 'NEEDS_REVIEW', now, board ? now : null]);
      return 'SUGGESTED';
    });
  }

  /** Best effort for request handlers: a suggestion problem must never fail the user's own request. */
  async suggestQuietly(sourceUrl: string): Promise<void> {
    try { await this.suggest(sourceUrl); } catch { console.error('Could not record a job source suggestion.'); }
  }

  async list(filter: { status?: SuggestionStatus; limit?: number } = {}): Promise<SourceSuggestion[]> {
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 1_000);
    const rows = await this.#database.query<SourceSuggestion>(`SELECT ${COLUMNS}
      FROM job_source_suggestions ${filter.status ? 'WHERE status=$2' : ''}
      ORDER BY CASE status WHEN 'NEEDS_REVIEW' THEN 0 ELSE 1 END, times_suggested DESC, last_suggested_at DESC LIMIT $1`,
      filter.status ? [limit, filter.status] : [limit]);
    return rows.map(toSuggestion);
  }

  async counts(): Promise<Partial<Record<SuggestionStatus, number>>> {
    const rows = await this.#database.query<{ status: SuggestionStatus; total: number }>(
      'SELECT status, COUNT(*) AS total FROM job_source_suggestions GROUP BY status');
    return Object.fromEntries(rows.map((row) => [row.status, Number(row.total)]));
  }

  /**
   * An operator approves a board that was waiting for review. The collector then checks it and adds it if it has
   * jobs. A site without a known board cannot be approved: it needs a reader first (providers.py and the registry).
   */
  async approve(key: string, actor: string, note?: string): Promise<SourceSuggestion> {
    const current = await this.#find(key);
    if (!current.provider) {
      throw new SuggestionError(`${current.host} has no job board JobPilot can read. Add a reader for it first (docs/features/job-sources.md), or reject it.`);
    }
    if (current.status !== 'NEEDS_REVIEW' && current.status !== 'REJECTED') {
      throw new SuggestionError(`${key} is ${current.status}; only boards waiting for review or rejected can be approved.`);
    }
    await this.#decide(key, 'APPROVED', actor, note);
    return this.#find(key);
  }

  /** An operator says no. An added source stops being collected and its jobs leave the listing now. */
  async reject(key: string, actor: string, note?: string): Promise<SourceSuggestion> {
    const current = await this.#find(key);
    await this.#database.transaction(async (tx) => {
      await tx.execute(`UPDATE job_source_suggestions SET status='REJECTED', next_check_at=NULL, decided_at=$2, decided_by=$3, note=$4 WHERE key=$1`,
        [key, this.#now().toISOString(), actor, note ?? null]);
      if (current.status === 'ADDED' && current.sourceId) {
        await tx.execute('UPDATE job_sources SET enabled=0, updated_at=$2 WHERE id=$1', [current.sourceId, this.#now().toISOString()]);
        await tx.execute('UPDATE jobs SET active=0 WHERE source_id=$1 AND active=1', [current.sourceId]);
      }
    });
    return this.#find(key);
  }

  async #decide(key: string, status: SuggestionStatus, actor: string, note?: string): Promise<void> {
    const now = this.#now().toISOString();
    await this.#database.execute(`UPDATE job_source_suggestions SET status=$2, attempts=0, next_check_at=$3, decided_at=$3, decided_by=$4, note=$5 WHERE key=$1`,
      [key, status, now, actor, note ?? null]);
  }

  async #find(key: string): Promise<SourceSuggestion> {
    const row = await this.#database.queryOne<SourceSuggestion>(`SELECT ${COLUMNS} FROM job_source_suggestions WHERE key=$1`, [key]);
    if (!row) throw new SuggestionError(`No suggested source ${key}. List them with: pnpm admin sources suggestions`);
    return toSuggestion(row);
  }
}

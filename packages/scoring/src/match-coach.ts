/**
 * Match coach (docs/features/match-coach.md): a background check that looks for users whose saved searches found
 * nothing for a week and offers each one change that would have found something. It only suggests: nothing about
 * a user's search changes until they press Apply on their dashboard.
 *
 * Rules, not a language model: each suggestion is a single, explainable change worked out from the user's own
 * scores and search results, so it costs nothing to run and can say exactly why ("6/10 would have matched 4 jobs").
 *
 *   BELOW_MINIMUM (searches find jobs, none reach the bar) → LOWER_MINIMUM: the smallest step down that would have
 *     matched at least one job, never below 5 ("partial fit"), so it can't turn into "send me anything".
 *   FEW_RESULTS (searches find < 5 jobs) → DROP_LOCATION or DROP_WORK_MODE on the search that gains most.
 *   NO_CV → nothing here: the fix is the user's CV, which the dashboard already asks for.
 *
 * At most one open suggestion per user, at most one new one a week, and an open one expires after 14 days.
 */
import { randomUUID } from 'node:crypto';
import { agentAllowedSql, recordAgentRun } from '../../agents/src/agent-service.ts';
import type { Place } from '../../matching/src/places.ts';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import type { ApiPersistence } from '../../persistence/src/api-persistence.ts';
import { ScoringError, type SavedSearch, type ScoringService } from './scoring-service.ts';

export type SuggestionKind = 'LOWER_MINIMUM' | 'DROP_LOCATION' | 'DROP_WORK_MODE';
export interface MatchSuggestion {
  id: string; kind: SuggestionKind; savedSearchId: string; searchName: string;
  change: { minScore?: number; location?: ''; workMode?: '' };
  /** LOWER_MINIMUM: jobs it would have matched. DROP_*: jobs the search would find. */
  expected: number;
  /** One sentence for the dashboard. */
  message: string;
  createdAt: string;
}
export interface CoachStats { offered: number; accepted: number; dismissed: number; expired: number; pending: number }

const DAY = 86_400_000;
const FLOOR = 5;

export class MatchCoach {
  private readonly database: DatabasePort;
  private readonly scoring: ScoringService;
  private readonly persistence: Pick<ApiPersistence, 'listJobs'>;
  private readonly now: () => Date;
  constructor(database: DatabasePort, scoring: ScoringService, persistence: Pick<ApiPersistence, 'listJobs'>, now: () => Date = () => new Date()) {
    this.database = database; this.scoring = scoring; this.persistence = persistence; this.now = now;
  }

  /** One sweep over users who may need a suggestion; bounded by `limit`. Run by the worker every hour. */
  async sweep(limit = 100): Promise<{ checked: number; offered: number; expired: number }> {
    const now = this.now();
    const expired = (await this.database.execute(`UPDATE match_suggestions SET status = 'EXPIRED', decided_at = $1 WHERE status = 'PENDING' AND created_at < $2`,
      [now.toISOString(), new Date(now.getTime() - 14 * DAY).toISOString()])).changes;
    const users = await this.database.query<{ userId: string; tenantId: string }>(`SELECT DISTINCT s.user_id AS "userId", s.tenant_id AS "tenantId"
      FROM saved_searches s JOIN users u ON u.id = s.user_id AND u.suspended_at IS NULL
      WHERE s.active = 1 AND ${agentAllowedSql('coach', 's.user_id')} AND NOT EXISTS (SELECT 1 FROM match_suggestions m WHERE m.user_id = s.user_id AND m.tenant_id = s.tenant_id
        AND (m.status = 'PENDING' OR m.created_at >= $1))
      LIMIT $2`, [new Date(now.getTime() - 7 * DAY).toISOString(), limit]);
    let offered = 0;
    for (const user of users) {
      if (!await this.offer(user.userId, user.tenantId)) continue;
      offered++;
      await recordAgentRun(this.database, 'coach', user.userId, 'Suggested a search change');
    }
    return { checked: users.length, offered, expired };
  }

  /** Works out and stores a suggestion for one user, if they need one and one would help. */
  async offer(userId: string, tenantId: string): Promise<MatchSuggestion | null> {
    const why = await this.scoring.whyNoMatches(userId, tenantId);
    if (!why || why.reason === 'NO_CV') return null;
    const searches = (await this.scoring.listSearches(userId, tenantId)).filter((search) => search.active);
    const proposal = why.reason === 'BELOW_MINIMUM' ? await this.lowerMinimum(userId, tenantId, searches) : await this.broaden(searches, await this.scoring.home(userId, tenantId));
    if (!proposal) return null;
    const id = randomUUID();
    const createdAt = this.now().toISOString();
    await this.database.execute(`INSERT INTO match_suggestions (id, user_id, tenant_id, saved_search_id, kind, change_json, expected_matches, status, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8)`,
      [id, userId, tenantId, proposal.search.id, proposal.kind, JSON.stringify(proposal.change), proposal.expected, createdAt]);
    return describe({ id, kind: proposal.kind, savedSearchId: proposal.search.id, searchName: proposal.search.name, change: proposal.change, expected: proposal.expected, createdAt });
  }

  private async lowerMinimum(userId: string, tenantId: string, searches: SavedSearch[]) {
    // The search that sets the bar: the lowest minimum among them.
    const search = [...searches].sort((a, b) => a.minScore - b.minScore)[0];
    for (let minScore = search.minScore - 1; minScore >= FLOOR; minScore--) {
      // Scored jobs at or above the new bar that aren't already queued or dismissed: what Apply would bring in.
      const row = await this.database.queryOne<{ count: number }>(`SELECT COUNT(*) AS count FROM job_scores s
        WHERE s.user_id = $1 AND s.tenant_id = $2 AND s.score >= $3
          AND NOT EXISTS (SELECT 1 FROM application_queue q WHERE q.user_id = s.user_id AND q.tenant_id = s.tenant_id AND q.job_id = s.job_id)`,
        [userId, tenantId, minScore]);
      const expected = Number(row?.count ?? 0);
      if (expected > 0) return { kind: 'LOWER_MINIMUM' as const, search, change: { minScore }, expected };
    }
    return null;
  }

  private async broaden(searches: SavedSearch[], home: Place[]) {
    let best: { kind: SuggestionKind; search: SavedSearch; change: MatchSuggestion['change']; expected: number } | null = null;
    for (const search of searches) {
      const options: Array<[SuggestionKind, MatchSuggestion['change']]> = [];
      if (search.location) options.push(['DROP_LOCATION', { location: '' }]);
      if (search.workMode) options.push(['DROP_WORK_MODE', { workMode: '' }]);
      for (const [kind, change] of options) {
        const { total } = await this.persistence.listJobs({ query: search.query, location: change.location ?? search.location, home, unclearPlaces: true, workMode: change.workMode ?? search.workMode,
          minPayYearly: search.minPay, payCurrency: search.payCurrency, includeUnstatedPay: search.includeUnstatedPay, exclude: search.exclude, limit: 1, offset: 0 });
        if (total >= 5 && (!best || total > best.expected)) best = { kind, search, change, expected: total };
      }
    }
    return best;
  }

  /** The user's open suggestion, if any. */
  async pending(userId: string, tenantId: string): Promise<MatchSuggestion | null> {
    const row = await this.database.queryOne<{ id: string; kind: SuggestionKind; savedSearchId: string; searchName: string; changeJson: string; expected: number; createdAt: string }>(
      `SELECT m.id, m.kind, m.saved_search_id AS "savedSearchId", s.name AS "searchName", m.change_json AS "changeJson", m.expected_matches AS expected, m.created_at AS "createdAt"
       FROM match_suggestions m JOIN saved_searches s ON s.id = m.saved_search_id AND s.user_id = m.user_id
       WHERE m.user_id = $1 AND m.tenant_id = $2 AND m.status = 'PENDING' ORDER BY m.created_at DESC LIMIT 1`, [userId, tenantId]);
    return row ? describe({ ...row, expected: Number(row.expected), change: JSON.parse(row.changeJson) }) : null;
  }

  /** The user pressed Apply: change the search, and have it re-scored on the worker's next pass. */
  async accept(userId: string, tenantId: string, id: string): Promise<SavedSearch> {
    const suggestion = await this.pending(userId, tenantId);
    if (!suggestion || suggestion.id !== id) throw new ScoringError('NOT_FOUND', 'That suggestion is no longer open.');
    const updated = await this.scoring.updateSearch(userId, tenantId, suggestion.savedSearchId, suggestion.change);
    await this.database.execute('UPDATE saved_searches SET last_run_at = NULL WHERE id = $1 AND user_id = $2 AND tenant_id = $3', [suggestion.savedSearchId, userId, tenantId]);
    await this.decide(userId, tenantId, id, 'ACCEPTED');
    return updated;
  }

  async dismiss(userId: string, tenantId: string, id: string): Promise<void> {
    if (!await this.decide(userId, tenantId, id, 'DISMISSED')) throw new ScoringError('NOT_FOUND', 'That suggestion is no longer open.');
  }

  private async decide(userId: string, tenantId: string, id: string, status: 'ACCEPTED' | 'DISMISSED'): Promise<boolean> {
    return (await this.database.execute(`UPDATE match_suggestions SET status = $1, decided_at = $2 WHERE id = $3 AND user_id = $4 AND tenant_id = $5 AND status = 'PENDING'`,
      [status, this.now().toISOString(), id, userId, tenantId])).changes > 0;
  }

  /** Totals for the admin report: suggestions made in the last `days` days and what users did with them. */
  async stats(days = 7): Promise<CoachStats> {
    const rows = await this.database.query<{ status: string; count: number }>(`SELECT status, COUNT(*) AS count FROM match_suggestions WHERE created_at >= $1 GROUP BY status`,
      [new Date(this.now().getTime() - days * DAY).toISOString()]);
    const by = Object.fromEntries(rows.map((row) => [row.status, Number(row.count)]));
    const stats = { accepted: by.ACCEPTED ?? 0, dismissed: by.DISMISSED ?? 0, expired: by.EXPIRED ?? 0, pending: by.PENDING ?? 0 };
    return { offered: stats.accepted + stats.dismissed + stats.expired + stats.pending, ...stats };
  }
}

function describe(suggestion: Omit<MatchSuggestion, 'message'>): MatchSuggestion {
  const { kind, change, expected, searchName } = suggestion;
  const jobs = `${expected} job${expected === 1 ? '' : 's'}`;
  const message = kind === 'LOWER_MINIMUM'
    ? `Lower the minimum on "${searchName}" to ${change.minScore}/10: that would have matched ${jobs} this week.`
    : kind === 'DROP_LOCATION'
      ? `Remove the location filter from "${searchName}": it would find ${jobs} instead of almost none.`
      : `Remove the remote/hybrid/on-site filter from "${searchName}": it would find ${jobs} instead of almost none.`;
  return { ...suggestion, message };
}

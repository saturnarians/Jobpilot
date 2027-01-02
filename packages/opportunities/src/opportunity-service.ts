/**
 * Opportunities (docs/features/opportunities.md): scholarships, grants and fellowships from official program pages.
 *
 * - A listing an admin adds is shared with everyone; one a user adds is private to them (user_id set).
 * - Only open listings are shown: a deadline of today or later, or an explicit rolling deadline. No job removes
 *   expired rows; the query leaves them out, so a listing can never be shown a day too long.
 * - JobPilot never writes application text for these: many programs refuse AI-written applications. This package
 *   imports nothing that drafts, fills or submits (tests/opportunities.test.ts checks it).
 */
import { randomUUID } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { AI_POLICIES, FEES, KINDS, LEVELS, readProgramPage, type AiPolicy, type DraftListing, type Fee, type Kind, type Level } from './page-reader.ts';

export class OpportunityError extends Error {
  readonly code: 'VALIDATION' | 'NOT_FOUND' | 'CONFLICT' | 'UNREADABLE' | 'FORBIDDEN';
  constructor(code: OpportunityError['code'], message: string) { super(message); this.code = code; this.name = 'OpportunityError'; }
}

export interface Listing {
  id: string; kind: Kind; title: string; provider: string; officialUrl: string; summary: string | null;
  deadline: string | null; rolling: boolean; daysLeft: number | null; amount: string | null; level: Level; countries: string | null;
  applicationFee: Fee; aiPolicy: AiPolicy; requirements: string[]; shared: boolean; saved: boolean;
}
export interface Preferences { kinds: Kind[]; noFeeOnly: boolean; warnDays: number }
export interface ListFilter { kinds?: Kind[]; noFeeOnly?: boolean; closingWithinDays?: number; q?: string; savedOnly?: boolean; limit?: number }

export interface OpportunityDeps {
  /** Fetches a public HTTPS page (SSRF-safe); throws for private or unreachable addresses. */
  fetchPage(url: string): Promise<{ finalUrl: string; html: string }>;
  now?: () => Date;
}

const DEFAULT_PREFERENCES: Preferences = { kinds: [...KINDS], noFeeOnly: false, warnDays: 14 };
/** Sites whose terms forbid automated reading, and aggregators that copy other organisations' listings. */
const BLOCKED_HOSTS = /(^|\.)(linkedin\.com|facebook\.com|instagram\.com|x\.com|twitter\.com|tiktok\.com|indeed\.com|glassdoor\.[a-z.]+)$/i;

type Row = {
  id: string; kind: Kind; title: string; provider: string; official_url: string; summary: string | null; deadline: string | null;
  rolling: number; amount: string | null; level: Level; countries: string | null; application_fee: Fee; ai_policy: AiPolicy;
  requirements_json: string; user_id: string | null; saved: number;
};
const COLUMNS = `o.id, o.kind, o.title, o.provider, o.official_url, o.summary, o.deadline, o.rolling, o.amount, o.level, o.countries,
  o.application_fee, o.ai_policy, o.requirements_json, o.user_id`;

const text = (value: unknown, max: number, field: string, required = false): string | null => {
  if (value === undefined || value === null || value === '') {
    if (required) throw new OpportunityError('VALIDATION', `Add ${field}.`);
    return null;
  }
  if (typeof value !== 'string') throw new OpportunityError('VALIDATION', `${field[0]!.toUpperCase()}${field.slice(1)} must be text.`);
  const trimmed = value.replace(/\s+/g, ' ').trim();
  if (!trimmed && required) throw new OpportunityError('VALIDATION', `Add ${field}.`);
  if (trimmed.length > max) throw new OpportunityError('VALIDATION', `Keep ${field} under ${max} characters.`);
  return trimmed || null;
};
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T, field: string): T => {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return value as T;
  throw new OpportunityError('VALIDATION', `Choose a valid ${field}.`);
};

/** An https link with no credentials, normalised (no fragment). */
export function officialUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) throw new OpportunityError('VALIDATION', 'Paste the link to the official program page.');
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new OpportunityError('VALIDATION', 'That link is not valid.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) throw new OpportunityError('VALIDATION', 'Use an https link to the official program page.');
  if (BLOCKED_HOSTS.test(url.hostname)) throw new OpportunityError('VALIDATION', 'Use the program’s own page, not a social network or job board.');
  url.hash = '';
  return url.toString();
}

export class OpportunityService {
  private readonly database: DatabasePort;
  private readonly deps: OpportunityDeps;

  constructor(database: DatabasePort, deps: OpportunityDeps) {
    this.database = database;
    this.deps = deps;
  }

  private now(): Date { return this.deps.now ? this.deps.now() : new Date(); }
  private today(): string { return this.now().toISOString().slice(0, 10); }
  private plusDays(days: number): string { return new Date(this.now().getTime() + days * 86_400_000).toISOString().slice(0, 10); }

  /** Reads a program page into a draft for the user to check. Saves nothing. */
  async read(urlInput: unknown): Promise<DraftListing> {
    const url = officialUrl(urlInput);
    let page: { finalUrl: string; html: string };
    try { page = await this.deps.fetchPage(url); } catch {
      throw new OpportunityError('UNREADABLE', 'That page could not be read. Check the link, or fill in the details yourself.');
    }
    const finalUrl = officialUrl(page.finalUrl);
    return readProgramPage({ url: finalUrl, html: page.html, today: this.today() });
  }

  /** Saves a listing the user checked. Admins may share it with everyone; anyone else's stays private. */
  async create(userId: string, tenantId: string, isAdmin: boolean, input: Record<string, unknown>): Promise<Listing> {
    const shared = input.share === true;
    if (shared && !isAdmin) throw new OpportunityError('FORBIDDEN', 'Only an admin can share a listing with everyone.');
    const rolling = input.rolling === true;
    const deadline = rolling ? null : text(input.deadline, 10, 'the deadline', true);
    if (deadline && !/^\d{4}-\d{2}-\d{2}$/.test(deadline)) throw new OpportunityError('VALIDATION', 'Give the deadline as a date.');
    if (deadline && deadline < this.today()) throw new OpportunityError('VALIDATION', 'That deadline has passed. Only open opportunities can be added.');
    const requirements = Array.isArray(input.requirements) ? input.requirements : [];
    if (requirements.length > 20) throw new OpportunityError('VALIDATION', 'List at most 20 requirements.');
    const cleanRequirements = requirements.map((item) => text(item, 120, 'each requirement', true)!);
    const row = {
      id: `opp_${randomUUID()}`,
      kind: oneOf(input.kind, KINDS, 'SCHOLARSHIP', 'type'),
      title: text(input.title, 200, 'the name of the program', true)!,
      provider: text(input.provider, 200, 'who runs it', true)!,
      officialUrl: officialUrl(input.officialUrl),
      summary: text(input.summary, 2000, 'the summary'),
      amount: text(input.amount, 200, 'the amount'),
      level: oneOf(input.level, LEVELS, 'ANY', 'level'),
      countries: text(input.countries, 300, 'the countries'),
      fee: oneOf(input.applicationFee, FEES, 'UNKNOWN', 'application fee answer'),
      aiPolicy: oneOf(input.aiPolicy, AI_POLICIES, 'NOT_STATED', 'AI rule'),
    };
    const now = this.now().toISOString();
    try {
      await this.database.execute(`INSERT INTO opportunities (id, kind, title, provider, official_url, summary, deadline, rolling, amount, level, countries,
        application_fee, ai_policy, requirements_json, user_id, tenant_id, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $17)`,
        [row.id, row.kind, row.title, row.provider, row.officialUrl, row.summary, deadline, rolling ? 1 : 0, row.amount, row.level, row.countries,
          row.fee, row.aiPolicy, JSON.stringify(cleanRequirements), shared ? null : userId, shared ? null : tenantId, now]);
    } catch (error) {
      if (/unique|duplicate/i.test(String((error as Error).message))) throw new OpportunityError('CONFLICT', 'This program page is already listed.');
      throw error;
    }
    return (await this.get(userId, tenantId, row.id))!;
  }

  private visible(): string {
    // Shared listings, plus the user's own private ones; only open ones.
    return `(o.user_id IS NULL OR (o.user_id = $1 AND o.tenant_id = $2)) AND (o.rolling = 1 OR o.deadline >= $3)`;
  }

  private listing(row: Row): Listing {
    let requirements: string[] = [];
    try { const parsed = JSON.parse(row.requirements_json); if (Array.isArray(parsed)) requirements = parsed.filter((item): item is string => typeof item === 'string'); } catch { /* shown as none */ }
    const daysLeft = row.deadline ? Math.round((Date.parse(`${row.deadline}T00:00:00Z`) - Date.parse(`${this.today()}T00:00:00Z`)) / 86_400_000) : null;
    return {
      id: row.id, kind: row.kind, title: row.title, provider: row.provider, officialUrl: row.official_url, summary: row.summary,
      deadline: row.deadline, rolling: Number(row.rolling) === 1, daysLeft, amount: row.amount, level: row.level, countries: row.countries,
      applicationFee: row.application_fee, aiPolicy: row.ai_policy, requirements, shared: row.user_id === null, saved: Number(row.saved) === 1,
    };
  }

  async get(userId: string, tenantId: string, id: string): Promise<Listing | null> {
    const row = await this.database.queryOne<Row>(`SELECT ${COLUMNS}, CASE WHEN s.user_id IS NULL THEN 0 ELSE 1 END AS saved
      FROM opportunities o LEFT JOIN opportunity_saves s ON s.opportunity_id = o.id AND s.user_id = $1
      WHERE o.id = $4 AND ${this.visible()}`, [userId, tenantId, this.today(), id]);
    return row ? this.listing(row) : null;
  }

  /** Open listings, soonest deadline first (rolling ones last). */
  async list(userId: string, tenantId: string, filter: ListFilter = {}): Promise<Listing[]> {
    const params: unknown[] = [userId, tenantId, this.today()];
    const where = [this.visible()];
    const kinds = (filter.kinds ?? []).filter((kind) => (KINDS as readonly string[]).includes(kind));
    if (kinds.length && kinds.length < KINDS.length) where.push(`o.kind IN (${kinds.map((kind) => { params.push(kind); return `$${params.length}`; }).join(', ')})`);
    if (filter.noFeeOnly) where.push("o.application_fee = 'NONE'");
    if (filter.closingWithinDays) { params.push(this.plusDays(filter.closingWithinDays)); where.push(`o.rolling = 0 AND o.deadline <= $${params.length}`); }
    if (filter.savedOnly) where.push('s.user_id IS NOT NULL');
    for (const word of (filter.q ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)) {
      params.push(`%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      where.push(`(lower(o.title) LIKE $${params.length} ESCAPE '\\' OR lower(o.provider) LIKE $${params.length} ESCAPE '\\' OR lower(coalesce(o.countries, '')) LIKE $${params.length} ESCAPE '\\')`);
    }
    params.push(Math.min(Math.max(filter.limit ?? 100, 1), 200));
    const rows = await this.database.query<Row>(`SELECT ${COLUMNS}, CASE WHEN s.user_id IS NULL THEN 0 ELSE 1 END AS saved
      FROM opportunities o LEFT JOIN opportunity_saves s ON s.opportunity_id = o.id AND s.user_id = $1
      WHERE ${where.join(' AND ')} ORDER BY o.rolling, o.deadline, o.title LIMIT $${params.length}`, params);
    return rows.map((row) => this.listing(row));
  }

  /**
   * The dashboard's Closing soon card: saved listings closing within the user's warning window first, then shared
   * ones that match their preferences, at most 3.
   */
  async closingSoon(userId: string, tenantId: string): Promise<{ items: Listing[]; warnDays: number }> {
    const preferences = await this.preferences(userId, tenantId);
    const base = { closingWithinDays: preferences.warnDays, limit: 3 };
    const saved = await this.list(userId, tenantId, { ...base, savedOnly: true });
    const more = saved.length >= 3 ? [] : await this.list(userId, tenantId, { ...base, kinds: preferences.kinds, noFeeOnly: preferences.noFeeOnly });
    const items = [...saved, ...more.filter((item) => !saved.some((kept) => kept.id === item.id))].slice(0, 3);
    return { items, warnDays: preferences.warnDays };
  }

  async setSaved(userId: string, tenantId: string, id: string, saved: boolean): Promise<void> {
    if (!await this.get(userId, tenantId, id)) throw new OpportunityError('NOT_FOUND', 'That opportunity is not listed, or it has closed.');
    if (saved) {
      await this.database.execute(`INSERT INTO opportunity_saves (user_id, tenant_id, opportunity_id, created_at) VALUES ($1, $2, $3, $4)
        ON CONFLICT (user_id, opportunity_id) DO NOTHING`, [userId, tenantId, id, this.now().toISOString()]);
    } else {
      await this.database.execute('DELETE FROM opportunity_saves WHERE user_id = $1 AND opportunity_id = $2', [userId, id]);
    }
  }

  /** Removes the user's own listing; an admin may also remove a shared one. */
  async remove(userId: string, tenantId: string, isAdmin: boolean, id: string): Promise<void> {
    const result = await this.database.execute(
      `DELETE FROM opportunities WHERE id = $1 AND ((user_id = $2 AND tenant_id = $3)${isAdmin ? ' OR user_id IS NULL' : ''})`, [id, userId, tenantId]);
    if (!result.changes) throw new OpportunityError('NOT_FOUND', 'That opportunity is not yours to remove.');
  }

  async preferences(userId: string, tenantId: string): Promise<Preferences> {
    const row = await this.database.queryOne<{ kinds: string; no_fee_only: number; warn_days: number }>(
      'SELECT kinds, no_fee_only, warn_days FROM opportunity_preferences WHERE user_id = $1 AND tenant_id = $2', [userId, tenantId]);
    if (!row) return { ...DEFAULT_PREFERENCES, kinds: [...DEFAULT_PREFERENCES.kinds] };
    const kinds = row.kinds.split(',').filter((kind): kind is Kind => (KINDS as readonly string[]).includes(kind));
    return { kinds: kinds.length ? kinds : [...KINDS], noFeeOnly: Number(row.no_fee_only) === 1, warnDays: Number(row.warn_days) };
  }

  async setPreferences(userId: string, tenantId: string, input: Record<string, unknown>): Promise<Preferences> {
    const kinds = Array.isArray(input.kinds) ? [...new Set(input.kinds)] : [...KINDS];
    if (!kinds.length || kinds.some((kind) => !(KINDS as readonly unknown[]).includes(kind))) throw new OpportunityError('VALIDATION', 'Choose at least one type.');
    const warnDays = input.warnDays === undefined ? DEFAULT_PREFERENCES.warnDays : Number(input.warnDays);
    if (!Number.isInteger(warnDays) || warnDays < 1 || warnDays > 90) throw new OpportunityError('VALIDATION', 'Warn between 1 and 90 days before a deadline.');
    if (input.noFeeOnly !== undefined && typeof input.noFeeOnly !== 'boolean') throw new OpportunityError('VALIDATION', 'Choose yes or no for fee-free only.');
    await this.database.execute(`INSERT INTO opportunity_preferences (user_id, tenant_id, kinds, no_fee_only, warn_days, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (user_id) DO UPDATE SET kinds = excluded.kinds, no_fee_only = excluded.no_fee_only, warn_days = excluded.warn_days, updated_at = excluded.updated_at`,
      [userId, tenantId, KINDS.filter((kind) => kinds.includes(kind)).join(','), input.noFeeOnly === true ? 1 : 0, warnDays, this.now().toISOString()]);
    return this.preferences(userId, tenantId);
  }
}

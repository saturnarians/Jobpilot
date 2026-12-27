import { randomUUID } from 'node:crypto';
import { searchSynonyms, titleSearchTerms } from '../../matching/src/roles.ts';
import { readPlaces, wantedPlaces, type Place } from '../../matching/src/places.ts';
import type { DatabasePort } from './database-port.ts';
import { PLACE_KEY, placeKeys } from './place-filter.ts';

export interface ProfileFactRow {
  id: string; key: string; value: string; source: string; verified: number | boolean;
  createdAt?: string; updatedAt?: string;
}
export interface RequirementAnswerRow {
  requirementIndex: number; text: string; status: 'HAVE' | 'GAP'; factId: string | null;
}
export interface MaterialProvenance {
  profileId: string; profileVersion: number; generationConsentId: string;
  sourceFactIds: string[]; sourceCvDocumentId: string | null;
}
export interface SaveMaterialInput {
  id?: string; userId: string; tenantId: string; jobId?: string; instantApplySessionId?: string;
  type: 'COVER_LETTER' | 'TAILORED_CV' | 'SCREENING_ANSWERS'; content: string;
  claims: unknown[]; warnings: string[]; provenance?: MaterialProvenance;
}
export interface JobSearch {
  query: string; location: string; workMode: string; limit: number; offset: number;
  /** Where to look when `location` is empty (the person's country). */
  home?: Place[];
  /** Also return jobs whose location does not say whether they fit. */
  unclearPlaces?: boolean;
  /** Minimum pay per year in `payCurrency` (compared with the top of the job's range, made yearly). */
  minPayYearly?: number | null; payCurrency?: string | null;
  /** Keep jobs that state no pay, or pay in another currency (no conversion is done). Default true. */
  includeUnstatedPay?: boolean;
  /** Words that hide a job when they appear in its title or company (e.g. an agency, a sector). */
  exclude?: string[];
  /**
   * Count at most this many matches (the jobs page shows "1,000+"); counting every match costs a check per job.
   * Leave unset for an exact total (match coach, scoring).
   */
  countLimit?: number;
  /**
   * Hybrid search (docs/features/hybrid-search.md): only these jobs (the closest by meaning), and only those the
   * search words did NOT find, so no job is listed twice. Every other filter still applies.
   */
  similarIds?: string[];
}

/** Multipliers that turn a pay period into a yearly amount (2,080 working hours, 260 working days). */
export const YEARLY_SQL = (alias: string) => `(CASE ${alias}.pay_period WHEN 'YEAR' THEN 1 WHEN 'MONTH' THEN 12 WHEN 'WEEK' THEN 52 WHEN 'DAY' THEN 260 WHEN 'HOUR' THEN 2080 END)`;
export interface JobSearchResult {
  rows: Record<string, unknown>[]; total: number;
  /** True when countLimit stopped the count: there are at least `total` matches. */
  totalIsLowerBound?: boolean;
}

/**
 * FTS5 query for the job_search trigram index (migration 030) that finds every job containing any of the phrases,
 * or null when a phrase is too short to index (fewer than 3 characters): then search scans instead. With
 * detail=none a phrase becomes "all of its 3-letter pieces", a superset that the LIKE filters then check exactly.
 */
export function trigramMatchQuery(phrases: string[]): string | null {
  const groups: string[] = [];
  for (const phrase of phrases) {
    const characters = Array.from(phrase.toLowerCase());
    if (characters.length < 3) return null;
    const pieces = new Set<string>();
    for (let index = 0; index + 3 <= characters.length; index++) pieces.add(characters.slice(index, index + 3).join(''));
    groups.push(`(${[...pieces].map((piece) => `"${piece.replaceAll('"', '""')}"`).join(' AND ')})`);
  }
  return groups.length ? groups.join(' OR ') : null;
}

/**
 * HTTP-facing persistence operations. SQL stays here rather than in request handlers;
 * every owner-scoped operation includes both user and tenant predicates.
 */
/** Logo and size of a job's company, for queries that select from `jobs j` (041_company_details.sql). */
export const COMPANY_COLUMNS = `'/api/v1/company-logos/' || c.logo_id AS "companyLogo",c.employees AS "companyEmployees",c.employees_year AS "companyEmployeesYear"`;
export const COMPANY_JOIN = `LEFT JOIN company_details c ON c.source_id=j.source_id AND c.company IN (j.company,'')`;

export class ApiPersistence {
  private readonly database: DatabasePort;
  constructor(database: DatabasePort) { this.database = database; }

  async checkReady(): Promise<void> {
    await this.database.queryOne<{ ready: number }>('SELECT 1 AS ready');
  }

  async listProfileFacts(userId: string, tenantId: string, includeTimestamps = false): Promise<ProfileFactRow[]> {
    const timestamps = includeTimestamps ? ', created_at AS "createdAt", updated_at AS "updatedAt"' : '';
    return this.database.query<ProfileFactRow>(`SELECT id, fact_key AS key, fact_value AS value, source, verified${timestamps}
      FROM profile_facts WHERE user_id = $1 AND tenant_id = $2 ORDER BY created_at DESC`, [userId, tenantId]);
  }

  async upsertProfileFact(input: { id: string; userId: string; tenantId: string; key: string; value: string; source: string; now: string }): Promise<ProfileFactRow | undefined> {
    return this.database.transaction(async (tx) => {
      await tx.execute(`INSERT INTO profile_facts (id,user_id,tenant_id,fact_key,fact_value,source,verified,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,0,$7,$7)
        ON CONFLICT(user_id,fact_key) DO UPDATE SET fact_value=excluded.fact_value,source=excluded.source,verified=0,updated_at=excluded.updated_at`,
        [input.id,input.userId,input.tenantId,input.key,input.value,input.source,input.now]);
      return tx.queryOne<ProfileFactRow>(`SELECT id,fact_key AS key,fact_value AS value,source,verified,created_at AS "createdAt",updated_at AS "updatedAt"
        FROM profile_facts WHERE user_id=$1 AND tenant_id=$2 AND fact_key=$3`, [input.userId,input.tenantId,input.key]);
    });
  }

  async confirmProfileFact(factId: string, userId: string, tenantId: string, now: string): Promise<ProfileFactRow | undefined> {
    return this.database.transaction(async (tx) => {
      const result = await tx.execute('UPDATE profile_facts SET verified=1,updated_at=$1 WHERE id=$2 AND user_id=$3 AND tenant_id=$4',
        [now,factId,userId,tenantId]);
      if (!result.changes) return undefined;
      return tx.queryOne<ProfileFactRow>(`SELECT id,fact_key AS key,fact_value AS value,source,verified,created_at AS "createdAt",updated_at AS "updatedAt"
        FROM profile_facts WHERE id=$1 AND user_id=$2 AND tenant_id=$3`, [factId,userId,tenantId]);
    });
  }

  async listRequirementAnswers(sessionId: string, userId: string, tenantId: string): Promise<RequirementAnswerRow[]> {
    return this.database.query<RequirementAnswerRow>(`SELECT requirement_index AS "requirementIndex",requirement_text AS text,status,fact_id AS "factId"
      FROM instant_apply_requirement_answers WHERE session_id=$1 AND user_id=$2 AND tenant_id=$3 ORDER BY requirement_index`,
      [sessionId,userId,tenantId]);
  }

  async deleteRequirementAnswer(sessionId: string, index: number, userId: string, tenantId: string): Promise<void> {
    await this.database.execute('DELETE FROM instant_apply_requirement_answers WHERE session_id=$1 AND requirement_index=$2 AND user_id=$3 AND tenant_id=$4',
      [sessionId,index,userId,tenantId]);
  }

  async upsertRequirementAnswer(input: { sessionId: string; index: number; userId: string; tenantId: string; text: string; status: 'HAVE' | 'GAP'; factId: string | null; now: string }): Promise<void> {
    await this.database.transaction(async (tx) => {
      const owner = await tx.queryOne<{id:string}>('SELECT id FROM instant_apply_sessions WHERE id=$1 AND user_id=$2 AND tenant_id=$3',
        [input.sessionId,input.userId,input.tenantId]);
      if (!owner) throw new Error('Requirement answer target is not owned by this account.');
      await tx.execute(`INSERT INTO instant_apply_requirement_answers(session_id,requirement_index,user_id,tenant_id,requirement_text,status,fact_id,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT(session_id,requirement_index) DO UPDATE SET requirement_text=excluded.requirement_text,status=excluded.status,fact_id=excluded.fact_id,updated_at=excluded.updated_at`,
        [input.sessionId,input.index,input.userId,input.tenantId,input.text,input.status,input.factId,input.now]);
    });
  }

  async listHandoffMaterials(sessionId: string, userId: string, tenantId: string, materialIds: string[]): Promise<Array<{id:string;reviewStatus:string;profileId:string|null;profileVersion:number|null}>> {
    if (!materialIds.length) return [];
    const values: unknown[] = [sessionId,userId,tenantId];
    const placeholders = materialIds.map((id) => { values.push(id); return `$${values.length}`; }).join(',');
    return this.database.query(`SELECT id,review_status AS "reviewStatus",profile_id AS "profileId",profile_version AS "profileVersion"
      FROM generated_materials WHERE instant_apply_session_id=$1 AND user_id=$2 AND tenant_id=$3 AND id IN (${placeholders})`, values);
  }

  async insertApplicationEvent(input: { id?: string; applicationId: string; userId: string; tenantId: string; eventType: string; metadata: unknown; now: string }): Promise<void> {
    await this.database.transaction(async (tx) => {
      const owner = await tx.queryOne<{id:string}>('SELECT id FROM applications WHERE id=$1 AND user_id=$2 AND tenant_id=$3',
        [input.applicationId,input.userId,input.tenantId]);
      if (!owner) throw new Error('Application event target is not owned by this account.');
      await tx.execute(`INSERT INTO application_events(id,application_id,user_id,tenant_id,event_type,metadata_json,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [input.id ?? randomUUID(),input.applicationId,input.userId,input.tenantId,input.eventType,JSON.stringify(input.metadata),input.now]);
    });
  }

  async listJobs(search: JobSearch): Promise<JobSearchResult> {
    const params: unknown[] = [];
    const add = (value: unknown) => { params.push(value); return `$${params.length}`; };
    const likePattern = (value: string) => `%${value.toLowerCase().replace(/[!%_]/g, '!$&')}%`;
    const query = search.query ? add(likePattern(search.query)) : null;
    // Word stems and other names for the same job, matched in titles only (docs/features/recommendations.md#words-and-titles):
    // "finance" also finds "Financial Analyst", "backend" also finds "Node.js Developer".
    const titleTermText = search.query ? titleSearchTerms(search.query) : [];
    const titleTerms = titleTermText.map((term) => add(likePattern(term)));
    // Other spellings of the same thing, matched everywhere the search looks: "k8s" also finds "Kubernetes".
    const synonymText = search.query ? searchSynonyms(search.query) : [];
    const synonyms = synonymText.map((term) => add(likePattern(term)));
    // Indexed candidates (job_search, migration 030) narrow the scan; the LIKE filters below still decide exactly.
    const matchQuery = search.query && this.database.jobSearchIndex && !search.similarIds ? trigramMatchQuery([search.query, ...titleTermText, ...synonymText]) : null;
    const indexed = matchQuery ? add(matchQuery) : null;
    // A place JobPilot knows is matched by country and state; other words are looked for in the location text.
    const wanted = wantedPlaces(search.location, search.home ?? []);
    const places = wanted ? (await placeKeys(this.database, [{ wanted, workMode: search.workMode }], search.unclearPlaces === true)).map(add) : null;
    const location = search.location && !wanted && !readPlaces(search.location).worldwide ? add(likePattern(search.location)) : null;
    const local = search.workMode === 'LOCAL';
    const workMode = search.workMode && !local ? add(search.workMode) : null;
    const minPay = typeof search.minPayYearly === 'number' && search.minPayYearly > 0 ? add(search.minPayYearly) : null;
    const currency = search.payCurrency && /^[A-Z]{3}$/.test(search.payCurrency) ? add(search.payCurrency) : null;
    const excluded = (search.exclude ?? []).map((word) => word.trim().toLowerCase()).filter((word) => word.length >= 2).slice(0, 20).map((word) => add(likePattern(word)));
    // The same filters, for any table alias (the listing and its duplicate check must agree).
    // `+d.active` keeps SQLite on the dedupe_key index for the duplicate check: without table statistics it would
    // otherwise pick the listing index ("all active jobs") and compare every job with every job.
    const similar = search.similarIds ? search.similarIds.slice(0, 500).map((id) => add(id)) : null;
    const wordMatch = (alias: string) => `(lower(${alias}.title) LIKE ${query} ESCAPE '!' OR lower(${alias}.company) LIKE ${query} ESCAPE '!' OR lower(COALESCE(${alias}.description, '')) LIKE ${query} ESCAPE '!'${titleTerms.map((term) => ` OR lower(${alias}.title) LIKE ${term} ESCAPE '!'`).join('')}${synonyms.map((term) => ` OR lower(${alias}.title) LIKE ${term} ESCAPE '!' OR lower(COALESCE(${alias}.description, '')) LIKE ${term} ESCAPE '!'`).join('')})`;
    // Which jobs the search finds: by its words, or (hybrid) the closest by meaning that the words missed.
    // For the duplicate check (alias d) in hybrid mode, any better copy passing the other filters hides the job:
    // it is either listed above as a word match or is a meaning candidate of its own.
    const matching = (alias: string): string[] => similar
      ? (alias === 'j' ? [similar.length ? `j.id IN (${similar.join(',')})` : '0', ...(query ? [`NOT ${wordMatch('j')}`] : [])] : [])
      : [...(indexed && alias === 'j' ? [`j.id IN (SELECT m.job_id FROM job_search s JOIN job_search_ids m ON m.rowid = s.rowid WHERE job_search MATCH ${indexed})`] : []),
        ...(query ? [wordMatch(alias)] : [])];
    const filters = (alias: string): string[] => [
      alias === 'd' ? '+d.active = 1' : `${alias}.active = 1`,
      ...matching(alias),
      ...(location ? [`lower(COALESCE(${alias}.location, '')) LIKE ${location} ESCAPE '!'`] : []),
      ...(places ? [places.length ? `${PLACE_KEY(alias)} IN (${places.join(',')})` : '1 = 0'] : []),
      ...(workMode ? [`${alias}.work_mode = ${workMode}`] : []),
      ...(local ? [`COALESCE(${alias}.work_mode, '') <> 'REMOTE'`] : []),
      ...(minPay !== null && currency ? [`((${alias}.pay_currency = ${currency} AND ${alias}.pay_max * ${YEARLY_SQL(alias)} >= ${minPay})${
        search.includeUnstatedPay === false ? '' : ` OR ${alias}.pay_max IS NULL OR ${alias}.pay_currency IS NULL OR ${alias}.pay_currency <> ${currency}`})`] : []),
      ...excluded.map((word) => `NOT (lower(${alias}.title) LIKE ${word} ESCAPE '!' OR lower(${alias}.company) LIKE ${word} ESCAPE '!')`),
    ];
    // Duplicates: hide a job when a *different* source lists the same opening (same dedupe_key) with a better
    // rank (the employer's own board beats an aggregator; ties go to the lower source id), and that copy also
    // matches the search. Several openings with one title within one source are all kept.
    const whereSql = [...filters('j'), `NOT EXISTS (SELECT 1 FROM jobs d WHERE d.dedupe_key = j.dedupe_key AND d.source_id <> j.source_id
        AND (d.dedupe_rank < j.dedupe_rank OR (d.dedupe_rank = j.dedupe_rank AND d.source_id < j.source_id))
        AND ${filters('d').join(' AND ')})`].join(' AND ');
    return this.database.transaction(async (tx) => {
      const cap = search.countLimit && search.countLimit > 0 ? Math.floor(search.countLimit) : null;
      const count = await tx.queryOne<{total:number|string}>(cap
        ? `SELECT COUNT(*) AS total FROM (SELECT 1 FROM jobs j WHERE ${whereSql} LIMIT ${cap + 1})`
        : `SELECT COUNT(*) AS total FROM jobs j WHERE ${whereSql}`, params);
      const counted = Number(count?.total ?? 0);
      const limit = add(search.limit), offset = add(search.offset);
      const rows = await tx.query(`SELECT j.id,j.title,j.company,j.location,j.work_mode AS "workMode",j.description,
        j.apply_url AS "applyUrl",j.source_url AS "sourceUrl",j.posted_at AS "postedAt",j.first_seen_at AS "firstSeenAt",
        j.last_seen_at AS "lastSeenAt",s.id AS "sourceId",s.name AS "sourceName",s.attribution,
        j.pay_min AS "payMin",j.pay_max AS "payMax",j.pay_currency AS "payCurrency",j.pay_period AS "payPeriod",j.pay_source AS "paySource",${COMPANY_COLUMNS}
        FROM jobs j JOIN job_sources s ON s.id=j.source_id ${COMPANY_JOIN} WHERE ${whereSql}
        ORDER BY COALESCE(j.posted_at,j.last_seen_at) DESC,j.id ASC LIMIT ${limit} OFFSET ${offset}`,
        [...params,search.limit,search.offset]);
      return cap && counted > cap ? { rows, total: cap, totalIsLowerBound: true } : { rows, total: counted };
    });
  }

  async listSavedJobs(userId: string, tenantId: string, status: string): Promise<Record<string, unknown>[]> {
    return this.database.query(`SELECT j.id,j.title,j.company,j.location,j.work_mode AS "workMode",j.apply_url AS "applyUrl",
      j.source_url AS "sourceUrl",j.posted_at AS "postedAt",sj.status,sj.notes,sj.saved_at AS "savedAt",sj.updated_at AS "updatedAt"
      FROM saved_jobs sj JOIN jobs j ON j.id=sj.job_id
      WHERE sj.user_id=$1 AND sj.tenant_id=$2 AND sj.status=$3 ORDER BY sj.updated_at DESC`, [userId,tenantId,status]);
  }

  async saveJob(userId: string, tenantId: string, jobId: string, now: string): Promise<boolean> {
    return this.database.transaction(async (tx) => {
      const job = await tx.queryOne<{id:string}>('SELECT id FROM jobs WHERE id=$1 AND active=1', [jobId]);
      if (!job) return false;
      await tx.execute(`INSERT INTO saved_jobs(user_id,tenant_id,job_id,status,saved_at,updated_at)
        VALUES($1,$2,$3,'SAVED',$4,$4)
        ON CONFLICT(user_id,tenant_id,job_id) DO UPDATE SET status='SAVED',updated_at=excluded.updated_at`,
        [userId,tenantId,jobId,now]);
      return true;
    });
  }

  async updateSavedJob(userId: string, tenantId: string, jobId: string, status: string, now: string): Promise<boolean> {
    const result = await this.database.execute('UPDATE saved_jobs SET status=$1,updated_at=$2 WHERE user_id=$3 AND tenant_id=$4 AND job_id=$5',
      [status,now,userId,tenantId,jobId]);
    return result.changes > 0;
  }

  async deleteSavedJob(userId: string, tenantId: string, jobId: string): Promise<boolean> {
    const result = await this.database.execute('DELETE FROM saved_jobs WHERE user_id=$1 AND tenant_id=$2 AND job_id=$3',
      [userId,tenantId,jobId]);
    return result.changes > 0;
  }

  async getJob(jobId: string): Promise<Record<string, unknown> | undefined> {
    return this.database.queryOne(`SELECT j.id,j.title,j.company,j.location,j.work_mode AS "workMode",j.description,
      j.apply_url AS "applyUrl",j.source_url AS "sourceUrl",j.posted_at AS "postedAt",j.first_seen_at AS "firstSeenAt",
      j.last_seen_at AS "lastSeenAt",s.id AS "sourceId",s.name AS "sourceName",s.attribution,
      j.pay_min AS "payMin",j.pay_max AS "payMax",j.pay_currency AS "payCurrency",j.pay_period AS "payPeriod",j.pay_source AS "paySource",${COMPANY_COLUMNS}
      FROM jobs j JOIN job_sources s ON s.id=j.source_id ${COMPANY_JOIN} WHERE j.id=$1 AND j.active=1`, [jobId]);
  }

  async getCompanyLogo(logoId: string): Promise<{ type: string; image: Uint8Array } | undefined> {
    return this.database.queryOne('SELECT logo_type AS "type",logo_image AS "image" FROM company_details WHERE logo_id=$1 LIMIT 1', [logoId]);
  }

  async getJobForPreparation(jobId: string): Promise<Record<string, unknown> | undefined> {
    return this.database.queryOne('SELECT id,title,company,apply_url AS "applyUrl",source_url AS "sourceUrl" FROM jobs WHERE id=$1 AND active=1', [jobId]);
  }

  async getJobForMatching(jobId: string): Promise<Record<string, unknown> | undefined> {
    return this.database.queryOne('SELECT id,title,company,location,work_mode AS "workMode",description FROM jobs WHERE id=$1 AND active=1', [jobId]);
  }

  async listApprovedSessionMaterials(sessionId: string, userId: string, tenantId: string): Promise<Array<{type:string;content:string;profileId:string|null;profileVersion:number|null}>> {
    return this.database.query(`SELECT material_type AS type,content,profile_id AS "profileId",profile_version AS "profileVersion" FROM generated_materials
      WHERE instant_apply_session_id=$1 AND user_id=$2 AND tenant_id=$3 AND review_status='APPROVED' ORDER BY updated_at DESC`, [sessionId,userId,tenantId]);
  }

  /** Screening answers drafted while a fill ran (created between its start and end), still waiting for review. */
  async listDraftedAnswersBetween(sessionId: string, userId: string, tenantId: string, from: string, to: string): Promise<Array<{ id: string; content: string }>> {
    return this.database.query(`SELECT id,content FROM generated_materials WHERE instant_apply_session_id=$1 AND user_id=$2 AND tenant_id=$3
      AND material_type='SCREENING_ANSWERS' AND review_status='NEEDS_USER_REVIEW' AND created_at>=$4 AND created_at<=$5 ORDER BY created_at`, [sessionId, userId, tenantId, from, to]);
  }

  async listMaterials(userId: string, tenantId: string): Promise<Record<string, unknown>[]> {
    return this.database.query(`SELECT id,job_id AS "jobId",instant_apply_session_id AS "instantApplySessionId",material_type AS type,content,
      claims_json AS "claimsJson",warnings_json AS "warningsJson",review_status AS "reviewStatus",profile_id AS "profileId",
      profile_version AS "profileVersion",generation_consent_id AS "generationConsentId",material_version AS "materialVersion",
      source_fact_ids_json AS "sourceFactIdsJson",source_cv_document_id AS "sourceCvDocumentId",
      created_at AS "createdAt",updated_at AS "updatedAt" FROM generated_materials
      WHERE user_id=$1 AND tenant_id=$2 ORDER BY updated_at DESC LIMIT 100`, [userId,tenantId]);
  }

  async getMaterialForExport(id: string, userId: string, tenantId: string): Promise<{ id: string; type: string; content: string; reviewStatus: string } | undefined> {
    return this.database.queryOne(`SELECT id,material_type AS type,content,review_status AS "reviewStatus" FROM generated_materials
      WHERE id=$1 AND user_id=$2 AND tenant_id=$3`, [id,userId,tenantId]);
  }

  async updateMaterialReview(id: string, userId: string, tenantId: string, status: string, now: string): Promise<boolean> {
    const result = await this.database.execute('UPDATE generated_materials SET review_status=$1,updated_at=$2 WHERE id=$3 AND user_id=$4 AND tenant_id=$5',
      [status,now,id,userId,tenantId]);
    return result.changes > 0;
  }

  async listJobSources(): Promise<Record<string, unknown>[]> {
    return this.database.query(`SELECT id,name,enabled,last_status AS status,last_fetched_at AS "lastFetchedAt",
      next_allowed_at AS "nextAllowedAt",last_error AS "lastError",requests_used AS "requestsUsed",retention_days AS "retentionDays"
      FROM job_sources ORDER BY name`);
  }

  async findCvRewording(userId: string, tenantId: string, hash: string): Promise<string[] | null> {
    const row = await this.database.queryOne<{ points: string }>('SELECT points_json AS points FROM cv_rewordings WHERE user_id=$1 AND tenant_id=$2 AND content_hash=$3', [userId, tenantId, hash]);
    return row ? JSON.parse(row.points) as string[] : null;
  }

  /** Keeps the first wording saved for this CV and job and returns it, so two runs at once end up with the same one. */
  async saveCvRewording(userId: string, tenantId: string, hash: string, points: string[], model: string | null): Promise<string[]> {
    await this.database.execute(`INSERT INTO cv_rewordings (user_id,tenant_id,content_hash,points_json,model,created_at) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (user_id,content_hash) DO NOTHING`, [userId, tenantId, hash, JSON.stringify(points), model, new Date().toISOString()]);
    return await this.findCvRewording(userId, tenantId, hash) ?? points;
  }

  async saveMaterial(input: SaveMaterialInput): Promise<string> {
    const id = input.id ?? randomUUID();
    const now = new Date().toISOString();
    await this.database.transaction(async (tx) => {
      if (input.instantApplySessionId) {
        const session = await tx.queryOne<{id:string}>('SELECT id FROM instant_apply_sessions WHERE id=$1 AND user_id=$2 AND tenant_id=$3',
          [input.instantApplySessionId,input.userId,input.tenantId]);
        if (!session) throw new Error('Instant Apply material target is not owned by this account.');
      }
      if (input.provenance) {
        if (!input.instantApplySessionId) throw new Error('Generation provenance requires an Instant Apply session.');
        // Lock the consent row in PostgreSQL; SQLite's adapter serializes BEGIN IMMEDIATE transactions.
        const consent = await tx.queryOne<Record<string, unknown>>(`SELECT c.material_types_json AS "materialTypesJson",c.max_materials AS "maxMaterials",
          c.revoked_at AS "revokedAt",c.expires_at AS "expiresAt",c.session_id AS "sessionId",c.profile_id AS "profileId",
          c.profile_version AS "profileVersion",s.candidate_profile_id AS "selectedProfileId",
          s.candidate_profile_version AS "selectedProfileVersion",g.enabled
          FROM generation_consents c
          JOIN instant_apply_sessions s ON s.id=c.session_id AND s.user_id=c.user_id AND s.tenant_id=c.tenant_id
          LEFT JOIN generation_preferences g ON g.user_id=c.user_id AND g.tenant_id=c.tenant_id
          WHERE c.id=$1 AND c.user_id=$2 AND c.tenant_id=$3 AND c.session_id=$4 FOR UPDATE`,
          [input.provenance.generationConsentId,input.userId,input.tenantId,input.instantApplySessionId]);
        const enabled = consent?.enabled === true || Number(consent?.enabled) === 1;
        if (!consent || !enabled) throw new GenerationPolicyError('GENERATION_DISABLED','Document generation is disabled in your settings.');
        const materialTypes = JSON.parse(String(consent.materialTypesJson)) as string[];
        if (consent.revokedAt || Date.parse(String(consent.expiresAt)) <= Date.now()
          || consent.profileId !== input.provenance.profileId || Number(consent.profileVersion) !== input.provenance.profileVersion
          || consent.selectedProfileId !== input.provenance.profileId || Number(consent.selectedProfileVersion) !== input.provenance.profileVersion
          || !materialTypes.includes(input.type)) {
          throw new GenerationPolicyError('CONSENT_REQUIRED','Generation permission changed or does not include this material type.');
        }
        const count = await tx.queryOne<{count:number|string}>('SELECT COUNT(*) AS count FROM generated_materials WHERE generation_consent_id=$1',
          [input.provenance.generationConsentId]);
        if (Number(count?.count ?? 0) >= Number(consent.maxMaterials)) {
          throw new GenerationPolicyError('BUDGET_EXHAUSTED','This job has reached its approved document-generation limit.');
        }
      }
      await tx.execute(`INSERT INTO generated_materials(id,user_id,tenant_id,job_id,instant_apply_session_id,material_type,content,claims_json,warnings_json,review_status,
        profile_id,profile_version,generation_consent_id,material_version,source_fact_ids_json,source_cv_document_id,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'NEEDS_USER_REVIEW',$10,$11,$12,1,$13,$14,$15,$15)`,
        [id,input.userId,input.tenantId,input.jobId ?? null,input.instantApplySessionId ?? null,input.type,input.content,
          JSON.stringify(input.claims),JSON.stringify(input.warnings),input.provenance?.profileId ?? null,input.provenance?.profileVersion ?? null,
          input.provenance?.generationConsentId ?? null,JSON.stringify(input.provenance?.sourceFactIds ?? []),
          input.provenance?.sourceCvDocumentId ?? null,now]);
    });
    return id;
  }
}

export class GenerationPolicyError extends Error {
  readonly code: 'GENERATION_DISABLED' | 'CONSENT_REQUIRED' | 'BUDGET_EXHAUSTED';
  constructor(code: GenerationPolicyError['code'], message: string) { super(message); this.name = 'GenerationPolicyError'; this.code = code; }
}

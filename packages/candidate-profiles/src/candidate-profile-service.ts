import { randomUUID } from 'node:crypto';
import type { DatabasePort, QueryExecutor } from '../../persistence/src/database-port.ts';

export const generatedMaterialTypes = ['COVER_LETTER', 'TAILORED_CV', 'SCREENING_ANSWERS'] as const;
export type GeneratedMaterialType = (typeof generatedMaterialTypes)[number];
export type CandidateProfileErrorCode = 'VALIDATION' | 'NOT_FOUND' | 'CONFLICT' | 'GENERATION_DISABLED' | 'CONSENT_REQUIRED' | 'BUDGET_EXHAUSTED';

export class CandidateProfileError extends Error {
  readonly code: CandidateProfileErrorCode;
  constructor(code: CandidateProfileErrorCode, message: string) { super(message); this.name = 'CandidateProfileError'; this.code = code; }
}

type ProfileFactInput = { factId: string; presentationOverride?: string | null };
type ProfileSnapshot = {
  profileId: string; name: string; summary: string | null; version: number;
  facts: Array<{ id: string; key: string; value: string; canonicalValue: string; source: string; verified: number; presentationOverride: string | null; presentationVerified: boolean }>;
  cvDocuments: Array<{ id: string; originalName: string; mimeType: string; sizeBytes: number; sha256: string; scanStatus: string }>;
};

const PROFILE_COLUMNS = 'id,name,summary,version,created_at AS "createdAt",updated_at AS "updatedAt"';

/** Shared-fact candidate profiles with immutable snapshots, fully async for PostgreSQL. */
export class CandidateProfileService {
  private readonly database: DatabasePort;
  constructor(database: DatabasePort) { this.database = database; }

  async list(userId: string, tenantId: string) {
    await this.createFromResume(userId,tenantId);
    return this.database.query(`SELECT ${PROFILE_COLUMNS} FROM candidate_profiles
      WHERE user_id=$1 AND tenant_id=$2 AND archived_at IS NULL ORDER BY updated_at DESC`,[userId,tenantId]);
  }

  /** Someone with a resume or a CV and no profile yet (archived ones count) gets "My resume": all their facts and newest CVs. */
  private async createFromResume(userId: string, tenantId: string) {
    const counts = await this.database.queryOne<{profiles:number|string;sources:number|string}>(`SELECT
      (SELECT COUNT(*) FROM candidate_profiles WHERE user_id=$1 AND tenant_id=$2) AS profiles,
      (SELECT COUNT(*) FROM resume_profiles WHERE user_id=$1 AND tenant_id=$2) + (SELECT COUNT(*) FROM cv_documents WHERE user_id=$1 AND tenant_id=$2) AS sources`,
      [userId,tenantId]);
    if (Number(counts?.profiles) > 0 || !Number(counts?.sources)) return;
    const facts = await this.database.query<{id:string}>('SELECT id FROM profile_facts WHERE user_id=$1 AND tenant_id=$2 ORDER BY created_at LIMIT 100',[userId,tenantId]);
    const cvs = await this.database.query<{id:string}>('SELECT id FROM cv_documents WHERE user_id=$1 AND tenant_id=$2 ORDER BY created_at DESC LIMIT 10',[userId,tenantId]);
    try { await this.create(userId,tenantId,{name:'My resume',facts:facts.map((fact) => ({factId:fact.id})),cvDocumentIds:cvs.map((cv) => cv.id)}); }
    catch (error) { if (!(error instanceof CandidateProfileError && error.code === 'CONFLICT')) throw error; } // another request made it first
  }

  async get(userId: string, tenantId: string, profileId: string) {
    const row = await this.database.queryOne<{id:string;name:string;summary:string|null;version:number;createdAt:string;updatedAt:string}>(`SELECT ${PROFILE_COLUMNS} FROM candidate_profiles
      WHERE id=$1 AND user_id=$2 AND tenant_id=$3 AND archived_at IS NULL`,[profileId,userId,tenantId]);
    if (!row) throw new CandidateProfileError('NOT_FOUND','Candidate profile not found.');
    const snapshot = await this.readVersion(this.database,profileId,(row as {version:number}).version);
    return { ...row, facts:snapshot.facts, cvDocuments:snapshot.cvDocuments };
  }

  async create(userId: string, tenantId: string, input: { name?: unknown; summary?: unknown; facts?: unknown; cvDocumentIds?: unknown }) {
    const name = text(input.name,'name',80);
    const summary = input.summary === undefined || input.summary === null ? null : text(input.summary,'summary',500);
    const facts = normalizeFacts(input.facts ?? []);
    const cvIds = normalizeIds(input.cvDocumentIds ?? [],'cvDocumentIds',10);
    const id = randomUUID();
    const now = new Date().toISOString();
    try {
      await this.database.transaction(async (tx) => {
        await tx.execute(`INSERT INTO candidate_profiles(id,user_id,tenant_id,name,summary,version,created_at,updated_at)
          VALUES($1,$2,$3,$4,$5,1,$6,$7)`,[id,userId,tenantId,name,summary,now,now]);
        await this.replaceFacts(tx,id,userId,tenantId,facts,now);
        await this.replaceCvs(tx,id,userId,tenantId,cvIds,now);
        await this.writeVersion(tx,id,userId,tenantId,1);
      });
    } catch (error) { throw this.mapWriteError(error); }
    return this.get(userId,tenantId,id);
  }

  async update(userId: string, tenantId: string, profileId: string, input: { name?: unknown; summary?: unknown; facts?: unknown; cvDocumentIds?: unknown }) {
    const now = new Date().toISOString();
    try {
      await this.database.transaction(async (tx) => {
        const current = await tx.queryOne<{version:number}>(
          'SELECT version FROM candidate_profiles WHERE id=$1 AND user_id=$2 AND tenant_id=$3 AND archived_at IS NULL FOR UPDATE',
          [profileId,userId,tenantId]);
        if (!current) throw new CandidateProfileError('NOT_FOUND','Candidate profile not found.');
        const nextVersion = current.version + 1;
        if (input.name !== undefined || input.summary !== undefined) {
          const name = input.name === undefined ? undefined : text(input.name,'name',80);
          const summary = input.summary === undefined ? undefined : input.summary === null ? null : text(input.summary,'summary',500);
          await tx.execute(`UPDATE candidate_profiles SET name=COALESCE($1,name),summary=CASE WHEN $2 THEN $3 ELSE summary END,version=$4,updated_at=$5
            WHERE id=$6 AND user_id=$7 AND tenant_id=$8`,
            [name ?? null,input.summary !== undefined,summary ?? null,nextVersion,now,profileId,userId,tenantId]);
        } else {
          await tx.execute('UPDATE candidate_profiles SET version=$1,updated_at=$2 WHERE id=$3 AND user_id=$4 AND tenant_id=$5',
            [nextVersion,now,profileId,userId,tenantId]);
        }
        if (input.facts !== undefined) await this.replaceFacts(tx,profileId,userId,tenantId,normalizeFacts(input.facts),now);
        if (input.cvDocumentIds !== undefined) await this.replaceCvs(tx,profileId,userId,tenantId,normalizeIds(input.cvDocumentIds,'cvDocumentIds',10),now);
        await this.writeVersion(tx,profileId,userId,tenantId,nextVersion);
      });
    } catch (error) { throw this.mapWriteError(error); }
    return this.get(userId,tenantId,profileId);
  }

  /** Hides a profile from every list. Jobs already using it keep their snapshot; the name is freed for a new profile. */
  async archive(userId: string, tenantId: string, profileId: string) {
    const now = new Date().toISOString();
    const result = await this.database.execute(`UPDATE candidate_profiles SET archived_at=$1,updated_at=$1,
      name=substr(name,1,60)||' · archived '||substr(id,1,8) WHERE id=$2 AND user_id=$3 AND tenant_id=$4 AND archived_at IS NULL`,
      [now,profileId,userId,tenantId]);
    if (!result.changes) throw new CandidateProfileError('NOT_FOUND','Candidate profile not found.');
    return { archived: true };
  }

  async confirmPresentation(userId: string, tenantId: string, profileId: string, factId: string) {
    await this.database.transaction(async (tx) => {
      const result = await tx.execute(`UPDATE candidate_profile_facts SET presentation_verified=1
        WHERE profile_id=$1 AND fact_id=$2 AND user_id=$3 AND tenant_id=$4 AND presentation_override IS NOT NULL`,
        [profileId,factId,userId,tenantId]);
      if (!result.changes) throw new CandidateProfileError('NOT_FOUND','Profile fact or presentation override not found.');
      await this.bumpVersion(tx,profileId,userId,tenantId);
    });
    return this.get(userId,tenantId,profileId);
  }

  async selectForSession(userId: string, tenantId: string, sessionId: string, profileId: string) {
    return this.database.transaction(async (tx) => {
      const session = await tx.queryOne<{status:string}>(
        'SELECT status FROM instant_apply_sessions WHERE id=$1 AND user_id=$2 AND tenant_id=$3 FOR UPDATE',[sessionId,userId,tenantId]);
      if (!session) throw new CandidateProfileError('NOT_FOUND','Intake session not found.');
      if (session.status !== 'EXTRACTED') throw new CandidateProfileError('CONFLICT','Select a profile after the job has been extracted.');
      const profile = await tx.queryOne<{version:number}>(
        'SELECT version FROM candidate_profiles WHERE id=$1 AND user_id=$2 AND tenant_id=$3 AND archived_at IS NULL',[profileId,userId,tenantId]);
      if (!profile) throw new CandidateProfileError('NOT_FOUND','Candidate profile not found.');
      const snapshot = await this.readVersion(tx,profileId,profile.version);
      const now = new Date().toISOString();
      await tx.execute(`INSERT INTO candidate_profile_session_snapshots(session_id,profile_id,profile_version,user_id,tenant_id,snapshot_json,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(session_id) DO UPDATE SET profile_id=excluded.profile_id,
        profile_version=excluded.profile_version,user_id=excluded.user_id,tenant_id=excluded.tenant_id,
        snapshot_json=excluded.snapshot_json,created_at=excluded.created_at`,
        [sessionId,profileId,profile.version,userId,tenantId,JSON.stringify(snapshot),now]);
      await tx.execute('UPDATE instant_apply_sessions SET candidate_profile_id=$1,candidate_profile_version=$2 WHERE id=$3 AND user_id=$4 AND tenant_id=$5',
        [profileId,profile.version,sessionId,userId,tenantId]);
      await tx.execute('DELETE FROM instant_apply_requirement_answers WHERE session_id=$1 AND user_id=$2 AND tenant_id=$3',[sessionId,userId,tenantId]);
      await tx.execute('UPDATE generation_consents SET revoked_at=$1 WHERE session_id=$2 AND user_id=$3 AND tenant_id=$4 AND revoked_at IS NULL',
        [now,sessionId,userId,tenantId]);
      return { profileId,profileVersion:profile.version,facts:snapshot.facts.length,cvDocuments:snapshot.cvDocuments.length,selectedAt:now };
    });
  }

  async refreshProfilesForFact(userId: string, tenantId: string, factId: string, resetPresentation = false): Promise<void> {
    await this.database.transaction(async (tx) => {
      if (resetPresentation) await tx.execute('UPDATE candidate_profile_facts SET presentation_verified=0 WHERE fact_id=$1 AND user_id=$2 AND tenant_id=$3',[factId,userId,tenantId]);
      const profiles = await tx.query<{profileId:string}>(
        'SELECT profile_id AS "profileId" FROM candidate_profile_facts WHERE fact_id=$1 AND user_id=$2 AND tenant_id=$3',[factId,userId,tenantId]);
      for (const profile of profiles) await this.bumpVersion(tx,profile.profileId,userId,tenantId);
    });
  }

  async refreshProfilesForCvDocument(userId: string, tenantId: string, documentId: string): Promise<void> {
    await this.database.transaction(async (tx) => {
      const profiles = await tx.query<{profileId:string}>(
        'SELECT profile_id AS "profileId" FROM candidate_profile_cv_documents WHERE document_id=$1 AND user_id=$2 AND tenant_id=$3',
        [documentId,userId,tenantId]);
      for (const profile of profiles) {
        await tx.execute('DELETE FROM candidate_profile_cv_documents WHERE profile_id=$1 AND document_id=$2 AND user_id=$3 AND tenant_id=$4',
          [profile.profileId,documentId,userId,tenantId]);
        await this.bumpVersion(tx,profile.profileId,userId,tenantId);
      }
    });
  }

  async getSessionProfile(userId: string, tenantId: string, sessionId: string): Promise<ProfileSnapshot | null> {
    const row = await this.database.queryOne<{snapshotJson:string}>(
      'SELECT snapshot_json AS "snapshotJson" FROM candidate_profile_session_snapshots WHERE session_id=$1 AND user_id=$2 AND tenant_id=$3',
      [sessionId,userId,tenantId]);
    return row ? JSON.parse(row.snapshotJson) as ProfileSnapshot : null;
  }

  async getSessionFacts(userId: string, tenantId: string, sessionId: string) {
    const snapshot = await this.getSessionProfile(userId,tenantId,sessionId);
    if (!snapshot) throw new CandidateProfileError('CONFLICT','Select a candidate profile for this job before matching or drafting.');
    return snapshot.facts.map((fact) => ({
      id:fact.id,key:fact.key,value:fact.presentationVerified && fact.presentationOverride ? fact.presentationOverride : fact.canonicalValue,
      canonicalValue:fact.canonicalValue,source:fact.source,verified:fact.verified,
    }));
  }

  async getGenerationPreference(userId: string, tenantId: string) {
    const row = await this.database.queryOne<{enabled:boolean|number;maxMaterialsPerJob:number;updatedAt:string}>(
      'SELECT enabled,max_materials_per_job AS "maxMaterialsPerJob",updated_at AS "updatedAt" FROM generation_preferences WHERE user_id=$1 AND tenant_id=$2',
      [userId,tenantId]);
    return row ? { ...row,enabled:row.enabled === true || row.enabled === 1 } : { enabled:false,maxMaterialsPerJob:3,updatedAt:null };
  }

  async setGenerationPreference(userId: string, tenantId: string, input: { enabled?: unknown; maxMaterialsPerJob?: unknown }) {
    if (typeof input.enabled !== 'boolean') throw new CandidateProfileError('VALIDATION','enabled must be a boolean.');
    const current = await this.getGenerationPreference(userId,tenantId);
    const max = input.maxMaterialsPerJob === undefined ? current.maxMaterialsPerJob : Number(input.maxMaterialsPerJob);
    if (!Number.isInteger(max) || max < 1 || max > 5) throw new CandidateProfileError('VALIDATION','maxMaterialsPerJob must be between 1 and 5.');
    const now = new Date().toISOString();
    await this.database.transaction(async (tx) => {
      await tx.execute(`INSERT INTO generation_preferences(user_id,tenant_id,enabled,max_materials_per_job,updated_at)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(user_id,tenant_id) DO UPDATE SET enabled=excluded.enabled,
        max_materials_per_job=excluded.max_materials_per_job,updated_at=excluded.updated_at`,
        [userId,tenantId,input.enabled,max,now]);
      // Changing generation settings invalidates earlier per-job grants.
      await tx.execute('UPDATE generation_consents SET revoked_at=$1 WHERE user_id=$2 AND tenant_id=$3 AND revoked_at IS NULL',[now,userId,tenantId]);
    });
    return this.getGenerationPreference(userId,tenantId);
  }

  async grantGenerationConsent(userId: string, tenantId: string, sessionId: string, input: { materialTypes?: unknown; maxMaterials?: unknown; expiresAt?: unknown }) {
    const [snapshot,preference] = await Promise.all([
      this.getSessionProfile(userId,tenantId,sessionId),this.getGenerationPreference(userId,tenantId),
    ]);
    if (!snapshot) throw new CandidateProfileError('CONFLICT','Select a candidate profile before granting generation consent.');
    if (!preference.enabled) throw new CandidateProfileError('GENERATION_DISABLED','Enable document generation in your settings before granting per-job consent.');
    if (!Array.isArray(input.materialTypes) || !input.materialTypes.length || input.materialTypes.length > generatedMaterialTypes.length
      || input.materialTypes.some((type) => typeof type !== 'string' || !generatedMaterialTypes.includes(type as GeneratedMaterialType))
      || new Set(input.materialTypes).size !== input.materialTypes.length) {
      throw new CandidateProfileError('VALIDATION','Choose one or more supported material types without duplicates.');
    }
    const max = input.maxMaterials === undefined ? Math.min(3,preference.maxMaterialsPerJob) : Number(input.maxMaterials);
    if (!Number.isInteger(max) || max < 1 || max > preference.maxMaterialsPerJob) throw new CandidateProfileError('VALIDATION','maxMaterials must fit your configured per-job limit.');
    const expiresAt = input.expiresAt === undefined ? new Date(Date.now()+24*60*60_000).toISOString() : input.expiresAt;
    if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now() || Date.parse(expiresAt) > Date.now()+7*24*60*60_000) throw new CandidateProfileError('VALIDATION','expiresAt must be within the next seven days.');
    const now = new Date().toISOString();
    return this.database.transaction(async (tx) => {
      const session = await tx.queryOne<{profileId:string;profileVersion:number}>(
        'SELECT candidate_profile_id AS "profileId",candidate_profile_version AS "profileVersion" FROM instant_apply_sessions WHERE id=$1 AND user_id=$2 AND tenant_id=$3 FOR UPDATE',
        [sessionId,userId,tenantId]);
      if (!session || session.profileId !== snapshot.profileId || session.profileVersion !== snapshot.version) {
        throw new CandidateProfileError('CONFLICT','The selected profile changed. Refresh the job preparation before granting consent.');
      }
      const id = randomUUID();
      await tx.execute(`INSERT INTO generation_consents(id,session_id,profile_id,profile_version,user_id,tenant_id,material_types_json,max_materials,policy_version,granted_at,expires_at,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [id,sessionId,session.profileId,session.profileVersion,userId,tenantId,JSON.stringify(input.materialTypes),max,'generation-v1',now,new Date(expiresAt).toISOString(),now]);
      const consent = await this.getGenerationConsentWith(tx,userId,tenantId,sessionId);
      if (!consent) throw new Error('Generation consent insert completed without a readable row.');
      return consent;
    });
  }

  async getGenerationConsent(userId: string, tenantId: string, sessionId: string) {
    return this.getGenerationConsentWith(this.database,userId,tenantId,sessionId);
  }

  async revokeGenerationConsent(userId: string, tenantId: string, sessionId: string) {
    return this.database.transaction(async (tx) => {
      const result = await tx.execute('UPDATE generation_consents SET revoked_at=$1 WHERE session_id=$2 AND user_id=$3 AND tenant_id=$4 AND revoked_at IS NULL',
        [new Date().toISOString(),sessionId,userId,tenantId]);
      if (!result.changes) throw new CandidateProfileError('NOT_FOUND','Active generation consent not found.');
      const consent = await this.getGenerationConsentWith(tx,userId,tenantId,sessionId);
      if (!consent) throw new Error('Generation consent disappeared during revocation.');
      return consent;
    });
  }

  async assertCanGenerate(userId: string, tenantId: string, sessionId: string, type: GeneratedMaterialType) {
    const [preference,consent,session] = await Promise.all([
      this.getGenerationPreference(userId,tenantId),this.getGenerationConsent(userId,tenantId,sessionId),
      this.database.queryOne<{profileId:string;profileVersion:number}>(
        'SELECT candidate_profile_id AS "profileId",candidate_profile_version AS "profileVersion" FROM instant_apply_sessions WHERE id=$1 AND user_id=$2 AND tenant_id=$3',
        [sessionId,userId,tenantId]),
    ]);
    if (!preference.enabled) throw new CandidateProfileError('GENERATION_DISABLED','Document generation is disabled in your settings.');
    if (!consent || consent.revokedAt || Date.parse(consent.expiresAt) <= Date.now() || !consent.materialTypes.includes(type)
      || !session || session.profileId !== consent.profileId || session.profileVersion !== consent.profileVersion) {
      throw new CandidateProfileError('CONSENT_REQUIRED','Grant active per-job consent for this material type and selected profile version before generating it.');
    }
    const count = await this.database.queryOne<{count:number}>('SELECT COUNT(*) AS count FROM generated_materials WHERE generation_consent_id=$1',[consent.id]);
    if (Number(count?.count ?? 0) >= consent.maxMaterials) throw new CandidateProfileError('BUDGET_EXHAUSTED','This job has reached its approved document-generation limit.');
    return consent;
  }

  private async getGenerationConsentWith(tx: QueryExecutor,userId: string,tenantId: string,sessionId: string) {
    const row = await tx.queryOne<{id:string;profileId:string;profileVersion:number;materialTypesJson:string;maxMaterials:number;policyVersion:string;grantedAt:string;expiresAt:string;revokedAt:string|null}>(
      `SELECT id,profile_id AS "profileId",profile_version AS "profileVersion",material_types_json AS "materialTypesJson",
        max_materials AS "maxMaterials",policy_version AS "policyVersion",granted_at AS "grantedAt",expires_at AS "expiresAt",revoked_at AS "revokedAt"
        FROM generation_consents WHERE session_id=$1 AND user_id=$2 AND tenant_id=$3 ORDER BY granted_at DESC LIMIT 1`,
      [sessionId,userId,tenantId]);
    return row ? { ...row,materialTypes:JSON.parse(row.materialTypesJson) as GeneratedMaterialType[] } : null;
  }

  private async replaceFacts(tx: QueryExecutor,profileId: string,userId: string,tenantId: string,facts: ProfileFactInput[],now: string) {
    for (const fact of facts) {
      const exists = await tx.queryOne<{id:string}>('SELECT id FROM profile_facts WHERE id=$1 AND user_id=$2 AND tenant_id=$3',[fact.factId,userId,tenantId]);
      if (!exists) throw new CandidateProfileError('VALIDATION','Every selected fact must belong to your account.');
    }
    await tx.execute('DELETE FROM candidate_profile_facts WHERE profile_id=$1 AND user_id=$2 AND tenant_id=$3',[profileId,userId,tenantId]);
    for (const [index,fact] of facts.entries()) await tx.execute(`INSERT INTO candidate_profile_facts(profile_id,fact_id,user_id,tenant_id,presentation_override,presentation_verified,position,created_at)
      VALUES($1,$2,$3,$4,$5,0,$6,$7)`,[profileId,fact.factId,userId,tenantId,fact.presentationOverride,index,now]);
  }

  private async replaceCvs(tx: QueryExecutor,profileId: string,userId: string,tenantId: string,ids: string[],now: string) {
    for (const id of ids) {
      const exists = await tx.queryOne<{id:string}>('SELECT id FROM cv_documents WHERE id=$1 AND user_id=$2 AND tenant_id=$3',[id,userId,tenantId]);
      if (!exists) throw new CandidateProfileError('VALIDATION','Every selected CV must belong to your account.');
    }
    await tx.execute('DELETE FROM candidate_profile_cv_documents WHERE profile_id=$1 AND user_id=$2 AND tenant_id=$3',[profileId,userId,tenantId]);
    for (const [index,id] of ids.entries()) await tx.execute(`INSERT INTO candidate_profile_cv_documents(profile_id,document_id,user_id,tenant_id,position,is_primary,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,[profileId,id,userId,tenantId,index,index===0,now]);
  }

  private async writeVersion(tx: QueryExecutor,profileId: string,userId: string,tenantId: string,version: number) {
    const profile = await tx.queryOne<{name:string;summary:string|null}>(
      'SELECT name,summary FROM candidate_profiles WHERE id=$1 AND user_id=$2 AND tenant_id=$3',[profileId,userId,tenantId]);
    if (!profile) throw new CandidateProfileError('NOT_FOUND','Candidate profile not found.');
    const facts = await tx.query<any>(`SELECT f.id,f.fact_key AS key,f.fact_value AS value,f.source,f.verified,
      pf.presentation_override AS "presentationOverride",pf.presentation_verified AS "presentationVerified"
      FROM candidate_profile_facts pf JOIN profile_facts f ON f.id=pf.fact_id AND f.user_id=pf.user_id AND f.tenant_id=pf.tenant_id
      WHERE pf.profile_id=$1 AND pf.user_id=$2 AND pf.tenant_id=$3 ORDER BY pf.position`,[profileId,userId,tenantId]);
    const cvs = await tx.query<any>(`SELECT c.id,c.original_name AS "originalName",c.mime_type AS "mimeType",c.size_bytes AS "sizeBytes",c.sha256,c.scan_status AS "scanStatus"
      FROM candidate_profile_cv_documents pc JOIN cv_documents c ON c.id=pc.document_id AND c.user_id=pc.user_id AND c.tenant_id=pc.tenant_id
      WHERE pc.profile_id=$1 AND pc.user_id=$2 AND pc.tenant_id=$3 ORDER BY pc.position`,[profileId,userId,tenantId]);
    const snapshot: ProfileSnapshot = {
      profileId,name:profile.name,summary:profile.summary,version,
      facts:facts.map((fact) => ({...fact,canonicalValue:fact.value,presentationVerified:fact.presentationVerified === true || fact.presentationVerified === 1})),
      cvDocuments:cvs,
    };
    await tx.execute('INSERT INTO candidate_profile_versions(profile_id,version,snapshot_json,created_by_user_id,created_at) VALUES($1,$2,$3,$4,$5)',
      [profileId,version,JSON.stringify(snapshot),userId,new Date().toISOString()]);
  }

  private async readVersion(tx: QueryExecutor,profileId: string,version: number): Promise<ProfileSnapshot> {
    const row = await tx.queryOne<{snapshotJson:string}>('SELECT snapshot_json AS "snapshotJson" FROM candidate_profile_versions WHERE profile_id=$1 AND version=$2',[profileId,version]);
    if (!row) throw new CandidateProfileError('CONFLICT','Candidate profile version snapshot is missing.');
    return JSON.parse(row.snapshotJson) as ProfileSnapshot;
  }

  private async bumpVersion(tx: QueryExecutor,profileId: string,userId: string,tenantId: string) {
    const row = await tx.queryOne<{version:number}>(
      'SELECT version FROM candidate_profiles WHERE id=$1 AND user_id=$2 AND tenant_id=$3 FOR UPDATE',[profileId,userId,tenantId]);
    if (!row) throw new CandidateProfileError('NOT_FOUND','Candidate profile not found.');
    const next = row.version + 1;
    await tx.execute('UPDATE candidate_profiles SET version=$1,updated_at=$2 WHERE id=$3 AND user_id=$4 AND tenant_id=$5',
      [next,new Date().toISOString(),profileId,userId,tenantId]);
    await this.writeVersion(tx,profileId,userId,tenantId,next);
  }

  private mapWriteError(error: unknown): Error {
    if (error instanceof CandidateProfileError) return error;
    if (typeof error === 'object' && error !== null && 'code' in error && (error as {code?:string}).code === '23505') {
      return new CandidateProfileError('CONFLICT','A candidate profile with this name already exists.');
    }
    if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) return new CandidateProfileError('CONFLICT','A candidate profile with this name already exists.');
    return error instanceof Error ? error : new Error('Candidate profile write failed.');
  }
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new CandidateProfileError('VALIDATION',`Invalid ${field}: expected 1-${max} characters.`);
  return value.trim();
}
function normalizeIds(value: unknown, field: string, max: number): string[] {
  if (!Array.isArray(value) || value.length > max || value.some((item) => typeof item !== 'string' || !item.trim()) || new Set(value).size !== value.length)
    throw new CandidateProfileError('VALIDATION',`${field} must be an array of up to ${max} unique IDs.`);
  return value as string[];
}
function normalizeFacts(value: unknown): ProfileFactInput[] {
  if (!Array.isArray(value) || value.length > 100) throw new CandidateProfileError('VALIDATION','facts must be an array of up to 100 selected facts.');
  const ids = new Set<string>();
  return value.map((item) => {
    if (!item || typeof item !== 'object' || typeof (item as any).factId !== 'string' || !(item as any).factId.trim()) throw new CandidateProfileError('VALIDATION','Each fact selection requires a factId.');
    const factId = (item as any).factId as string;
    if (ids.has(factId)) throw new CandidateProfileError('VALIDATION','A fact may only be selected once per profile.');
    ids.add(factId);
    const override = (item as any).presentationOverride;
    if (override !== undefined && override !== null && (typeof override !== 'string' || override.trim().length > 1000)) throw new CandidateProfileError('VALIDATION','presentationOverride must be at most 1,000 characters.');
    return {factId,presentationOverride:typeof override === 'string' && override.trim() ? override.trim() : null};
  });
}

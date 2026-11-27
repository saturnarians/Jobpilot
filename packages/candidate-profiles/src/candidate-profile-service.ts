import { randomUUID } from 'node:crypto';
import type { SqliteStore } from '../../persistence/src/sqlite-store.ts';

export const generatedMaterialTypes = ['COVER_LETTER', 'TAILORED_CV', 'SCREENING_ANSWERS'] as const;
export type GeneratedMaterialType = (typeof generatedMaterialTypes)[number];

export type CandidateProfileErrorCode = 'VALIDATION' | 'NOT_FOUND' | 'CONFLICT' | 'GENERATION_DISABLED' | 'CONSENT_REQUIRED' | 'BUDGET_EXHAUSTED';

export class CandidateProfileError extends Error {
  readonly code: CandidateProfileErrorCode;
  constructor(code: CandidateProfileErrorCode, message: string) {
    super(message);
    this.name = 'CandidateProfileError';
    this.code = code;
  }
}

type ProfileFactInput = { factId: string; presentationOverride?: string | null };
type ProfileSnapshot = {
  profileId: string;
  name: string;
  summary: string | null;
  version: number;
  facts: Array<{ id: string; key: string; value: string; canonicalValue: string; source: string; verified: number; presentationOverride: string | null; presentationVerified: boolean }>;
  cvDocuments: Array<{ id: string; originalName: string; mimeType: string; sizeBytes: number; sha256: string; scanStatus: string }>;
};

export class CandidateProfileService {
  private readonly store: SqliteStore;
  constructor(store: SqliteStore) { this.store = store; }

  list(userId: string, tenantId: string) {
    return this.store.db.prepare(`SELECT id,name,summary,version,created_at AS createdAt,updated_at AS updatedAt
      FROM candidate_profiles WHERE user_id=? AND tenant_id=? AND archived_at IS NULL ORDER BY updated_at DESC`).all(userId, tenantId);
  }

  get(userId: string, tenantId: string, profileId: string) {
    const row = this.store.db.prepare(`SELECT id,name,summary,version,created_at AS createdAt,updated_at AS updatedAt
      FROM candidate_profiles WHERE id=? AND user_id=? AND tenant_id=? AND archived_at IS NULL`).get(profileId,userId,tenantId) as any;
    if (!row) throw new CandidateProfileError('NOT_FOUND','Candidate profile not found.');
    const snapshot = this.readVersion(profileId, row.version);
    return { ...row, facts: snapshot.facts, cvDocuments: snapshot.cvDocuments };
  }

  create(userId: string, tenantId: string, input: { name?: unknown; summary?: unknown; facts?: unknown; cvDocumentIds?: unknown }) {
    const name = text(input.name, 'name', 80);
    const summary = input.summary === undefined || input.summary === null ? null : text(input.summary, 'summary', 500);
    const facts = normalizeFacts(input.facts ?? []);
    const cvIds = normalizeIds(input.cvDocumentIds ?? [], 'cvDocumentIds', 10);
    const id = randomUUID();
    const now = new Date().toISOString();
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.store.db.prepare(`INSERT INTO candidate_profiles(id,user_id,tenant_id,name,summary,version,created_at,updated_at)
        VALUES(?,?,?,?,?,1,?,?)`).run(id,userId,tenantId,name,summary,now,now);
      this.replaceFacts(id,userId,tenantId,facts,now);
      this.replaceCvs(id,userId,tenantId,cvIds,now);
      this.writeVersion(id,userId,tenantId,1);
      this.store.db.exec('COMMIT');
    } catch (error) { try { this.store.db.exec('ROLLBACK'); } catch {} throw this.mapWriteError(error); }
    return this.get(userId,tenantId,id);
  }

  update(userId: string, tenantId: string, profileId: string, input: { name?: unknown; summary?: unknown; facts?: unknown; cvDocumentIds?: unknown }) {
    const current = this.store.db.prepare('SELECT version FROM candidate_profiles WHERE id=? AND user_id=? AND tenant_id=? AND archived_at IS NULL').get(profileId,userId,tenantId) as {version:number}|undefined;
    if (!current) throw new CandidateProfileError('NOT_FOUND','Candidate profile not found.');
    const nextVersion = current.version + 1;
    const now = new Date().toISOString();
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      if (input.name !== undefined || input.summary !== undefined) {
        const name = input.name === undefined ? undefined : text(input.name,'name',80);
        const summary = input.summary === undefined ? undefined : input.summary === null ? null : text(input.summary,'summary',500);
        this.store.db.prepare(`UPDATE candidate_profiles SET name=COALESCE(?,name),summary=CASE WHEN ? THEN ? ELSE summary END,version=?,updated_at=?
          WHERE id=? AND user_id=? AND tenant_id=?`).run(name ?? null,input.summary !== undefined ? 1 : 0,summary ?? null,nextVersion,now,profileId,userId,tenantId);
      } else {
        this.store.db.prepare('UPDATE candidate_profiles SET version=?,updated_at=? WHERE id=? AND user_id=? AND tenant_id=?').run(nextVersion,now,profileId,userId,tenantId);
      }
      if (input.facts !== undefined) this.replaceFacts(profileId,userId,tenantId,normalizeFacts(input.facts),now);
      if (input.cvDocumentIds !== undefined) this.replaceCvs(profileId,userId,tenantId,normalizeIds(input.cvDocumentIds,'cvDocumentIds',10),now);
      this.writeVersion(profileId,userId,tenantId,nextVersion);
      this.store.db.exec('COMMIT');
    } catch (error) { try { this.store.db.exec('ROLLBACK'); } catch {} throw this.mapWriteError(error); }
    return this.get(userId,tenantId,profileId);
  }

  confirmPresentation(userId: string, tenantId: string, profileId: string, factId: string) {
    const result = this.store.db.prepare(`UPDATE candidate_profile_facts SET presentation_verified=1
      WHERE profile_id=? AND fact_id=? AND user_id=? AND tenant_id=? AND presentation_override IS NOT NULL`).run(profileId,factId,userId,tenantId);
    if (!result.changes) throw new CandidateProfileError('NOT_FOUND','Profile fact or presentation override not found.');
    this.bumpVersion(profileId,userId,tenantId);
    return this.get(userId,tenantId,profileId);
  }

  selectForSession(userId: string, tenantId: string, sessionId: string, profileId: string) {
    const session = this.store.db.prepare(`SELECT status FROM instant_apply_sessions WHERE id=? AND user_id=? AND tenant_id=?`).get(sessionId,userId,tenantId) as {status:string}|undefined;
    if (!session) throw new CandidateProfileError('NOT_FOUND','Intake session not found.');
    if (session.status !== 'EXTRACTED') throw new CandidateProfileError('CONFLICT','Select a profile after the job has been extracted.');
    const profile = this.store.db.prepare(`SELECT version FROM candidate_profiles WHERE id=? AND user_id=? AND tenant_id=? AND archived_at IS NULL`).get(profileId,userId,tenantId) as {version:number}|undefined;
    if (!profile) throw new CandidateProfileError('NOT_FOUND','Candidate profile not found.');
    const snapshot = this.readVersion(profileId,profile.version);
    const now = new Date().toISOString();
    this.store.db.exec('BEGIN IMMEDIATE');
    try {
      this.store.db.prepare(`INSERT INTO candidate_profile_session_snapshots(session_id,profile_id,profile_version,user_id,tenant_id,snapshot_json,created_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET profile_id=excluded.profile_id,profile_version=excluded.profile_version,
        user_id=excluded.user_id,tenant_id=excluded.tenant_id,snapshot_json=excluded.snapshot_json,created_at=excluded.created_at`)
        .run(sessionId,profileId,profile.version,userId,tenantId,JSON.stringify(snapshot),now);
      this.store.db.prepare('UPDATE instant_apply_sessions SET candidate_profile_id=?,candidate_profile_version=? WHERE id=? AND user_id=? AND tenant_id=?')
        .run(profileId,profile.version,sessionId,userId,tenantId);
      this.store.db.prepare('DELETE FROM instant_apply_requirement_answers WHERE session_id=? AND user_id=? AND tenant_id=?').run(sessionId,userId,tenantId);
      this.store.db.prepare('UPDATE generation_consents SET revoked_at=? WHERE session_id=? AND user_id=? AND tenant_id=? AND revoked_at IS NULL')
        .run(now,sessionId,userId,tenantId);
      this.store.db.exec('COMMIT');
    } catch (error) { try { this.store.db.exec('ROLLBACK'); } catch {} throw error; }
    return { profileId, profileVersion: profile.version, facts: snapshot.facts.length, cvDocuments: snapshot.cvDocuments.length, selectedAt: now };
  }

  refreshProfilesForFact(userId: string, tenantId: string, factId: string, resetPresentation = false): void {
    if (resetPresentation) this.store.db.prepare('UPDATE candidate_profile_facts SET presentation_verified=0 WHERE fact_id=? AND user_id=? AND tenant_id=?').run(factId,userId,tenantId);
    const profiles = this.store.db.prepare('SELECT profile_id AS profileId FROM candidate_profile_facts WHERE fact_id=? AND user_id=? AND tenant_id=?')
      .all(factId,userId,tenantId) as Array<{profileId:string}>;
    for (const profile of profiles) this.bumpVersion(profile.profileId,userId,tenantId);
  }

  refreshProfilesForCvDocument(userId: string, tenantId: string, documentId: string): void {
    const profiles = this.store.db.prepare('SELECT profile_id AS profileId FROM candidate_profile_cv_documents WHERE document_id=? AND user_id=? AND tenant_id=?')
      .all(documentId,userId,tenantId) as Array<{profileId:string}>;
    for (const profile of profiles) {
      this.store.db.prepare('DELETE FROM candidate_profile_cv_documents WHERE profile_id=? AND document_id=? AND user_id=? AND tenant_id=?').run(profile.profileId,documentId,userId,tenantId);
      this.bumpVersion(profile.profileId,userId,tenantId);
    }
  }

  getSessionProfile(userId: string, tenantId: string, sessionId: string): ProfileSnapshot | null {
    const row = this.store.db.prepare(`SELECT snapshot_json AS snapshotJson FROM candidate_profile_session_snapshots
      WHERE session_id=? AND user_id=? AND tenant_id=?`).get(sessionId,userId,tenantId) as {snapshotJson:string}|undefined;
    return row ? JSON.parse(row.snapshotJson) as ProfileSnapshot : null;
  }

  getSessionFacts(userId: string, tenantId: string, sessionId: string) {
    const snapshot = this.getSessionProfile(userId,tenantId,sessionId);
    if (!snapshot) throw new CandidateProfileError('CONFLICT','Select a candidate profile for this job before matching or drafting.');
    return snapshot.facts.map((fact) => ({
      id: fact.id, key: fact.key, value: fact.presentationVerified && fact.presentationOverride ? fact.presentationOverride : fact.canonicalValue,
      canonicalValue: fact.canonicalValue, source: fact.source, verified: fact.verified,
    }));
  }

  getGenerationPreference(userId: string, tenantId: string) {
    const row = this.store.db.prepare('SELECT enabled,max_materials_per_job AS maxMaterialsPerJob,updated_at AS updatedAt FROM generation_preferences WHERE user_id=? AND tenant_id=?').get(userId,tenantId) as any;
    return row ? { ...row, enabled: row.enabled === 1 } : { enabled: false, maxMaterialsPerJob: 3, updatedAt: null };
  }

  setGenerationPreference(userId: string, tenantId: string, input: { enabled?: unknown; maxMaterialsPerJob?: unknown }) {
    if (typeof input.enabled !== 'boolean') throw new CandidateProfileError('VALIDATION','enabled must be a boolean.');
    const max = input.maxMaterialsPerJob === undefined ? this.getGenerationPreference(userId,tenantId).maxMaterialsPerJob : Number(input.maxMaterialsPerJob);
    if (!Number.isInteger(max) || max < 1 || max > 5) throw new CandidateProfileError('VALIDATION','maxMaterialsPerJob must be between 1 and 5.');
    const now = new Date().toISOString();
    this.store.db.prepare(`INSERT INTO generation_preferences(user_id,tenant_id,enabled,max_materials_per_job,updated_at)
      VALUES(?,?,?,?,?) ON CONFLICT(user_id,tenant_id) DO UPDATE SET enabled=excluded.enabled,max_materials_per_job=excluded.max_materials_per_job,updated_at=excluded.updated_at`)
      .run(userId,tenantId,input.enabled ? 1 : 0,max,now);
    // Changing generation settings invalidates earlier per-job grants; the user must review and re-grant them.
    this.store.db.prepare('UPDATE generation_consents SET revoked_at=? WHERE user_id=? AND tenant_id=? AND revoked_at IS NULL').run(now,userId,tenantId);
    return this.getGenerationPreference(userId,tenantId);
  }

  grantGenerationConsent(userId: string, tenantId: string, sessionId: string, input: { materialTypes?: unknown; maxMaterials?: unknown; expiresAt?: unknown }) {
    if (!this.getSessionProfile(userId,tenantId,sessionId)) throw new CandidateProfileError('CONFLICT','Select a candidate profile before granting generation consent.');
    if (!this.getGenerationPreference(userId,tenantId).enabled) throw new CandidateProfileError('GENERATION_DISABLED','Enable document generation in your settings before granting per-job consent.');
    if (!Array.isArray(input.materialTypes) || !input.materialTypes.length || input.materialTypes.length > generatedMaterialTypes.length
      || input.materialTypes.some((type) => typeof type !== 'string' || !generatedMaterialTypes.includes(type as GeneratedMaterialType))
      || new Set(input.materialTypes).size !== input.materialTypes.length) {
      throw new CandidateProfileError('VALIDATION','Choose one or more supported material types without duplicates.');
    }
    const max = input.maxMaterials === undefined ? Math.min(3,this.getGenerationPreference(userId,tenantId).maxMaterialsPerJob) : Number(input.maxMaterials);
    if (!Number.isInteger(max) || max < 1 || max > this.getGenerationPreference(userId,tenantId).maxMaterialsPerJob) throw new CandidateProfileError('VALIDATION','maxMaterials must fit your configured per-job limit.');
    const expiresAt = input.expiresAt === undefined ? new Date(Date.now()+24*60*60_000).toISOString() : input.expiresAt;
    if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now() || Date.parse(expiresAt) > Date.now()+7*24*60*60_000) throw new CandidateProfileError('VALIDATION','expiresAt must be within the next seven days.');
    const session = this.store.db.prepare('SELECT candidate_profile_id AS profileId,candidate_profile_version AS profileVersion FROM instant_apply_sessions WHERE id=? AND user_id=? AND tenant_id=?').get(sessionId,userId,tenantId) as any;
    const id = randomUUID(); const now = new Date().toISOString();
    this.store.db.prepare(`INSERT INTO generation_consents(id,session_id,profile_id,profile_version,user_id,tenant_id,material_types_json,max_materials,policy_version,granted_at,expires_at,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,sessionId,session.profileId,session.profileVersion,userId,tenantId,JSON.stringify(input.materialTypes),max,'generation-v1',now,new Date(expiresAt).toISOString(),now);
    return this.getGenerationConsent(userId,tenantId,sessionId);
  }

  getGenerationConsent(userId: string, tenantId: string, sessionId: string) {
    const row = this.store.db.prepare(`SELECT id,profile_id AS profileId,profile_version AS profileVersion,material_types_json AS materialTypesJson,max_materials AS maxMaterials,policy_version AS policyVersion,
      granted_at AS grantedAt,expires_at AS expiresAt,revoked_at AS revokedAt FROM generation_consents
      WHERE session_id=? AND user_id=? AND tenant_id=? ORDER BY granted_at DESC LIMIT 1`).get(sessionId,userId,tenantId) as any;
    return row ? { ...row, materialTypes: JSON.parse(row.materialTypesJson) } : null;
  }

  revokeGenerationConsent(userId: string, tenantId: string, sessionId: string) {
    const result = this.store.db.prepare(`UPDATE generation_consents SET revoked_at=? WHERE session_id=? AND user_id=? AND tenant_id=? AND revoked_at IS NULL`)
      .run(new Date().toISOString(),sessionId,userId,tenantId);
    if (!result.changes) throw new CandidateProfileError('NOT_FOUND','Active generation consent not found.');
    return this.getGenerationConsent(userId,tenantId,sessionId);
  }

  assertCanGenerate(userId: string, tenantId: string, sessionId: string, type: GeneratedMaterialType) {
    if (!this.getGenerationPreference(userId,tenantId).enabled) throw new CandidateProfileError('GENERATION_DISABLED','Document generation is disabled in your settings.');
    const consent = this.getGenerationConsent(userId,tenantId,sessionId) as any;
    const session = this.store.db.prepare('SELECT candidate_profile_id AS profileId,candidate_profile_version AS profileVersion FROM instant_apply_sessions WHERE id=? AND user_id=? AND tenant_id=?').get(sessionId,userId,tenantId) as any;
    if (!consent || consent.revokedAt || Date.parse(consent.expiresAt) <= Date.now() || !consent.materialTypes.includes(type)
      || !session || session.profileId !== consent.profileId || session.profileVersion !== consent.profileVersion) {
      throw new CandidateProfileError('CONSENT_REQUIRED','Grant active per-job consent for this material type and selected profile version before generating it.');
    }
    const count = this.store.db.prepare('SELECT COUNT(*) AS count FROM generated_materials WHERE generation_consent_id=?').get(consent.id) as {count:number};
    if (count.count >= consent.maxMaterials) throw new CandidateProfileError('BUDGET_EXHAUSTED','This job has reached its approved document-generation limit.');
    return consent;
  }

  private replaceFacts(profileId: string,userId: string,tenantId: string,facts: ProfileFactInput[],now: string) {
    for (const fact of facts) {
      const exists = this.store.db.prepare('SELECT 1 FROM profile_facts WHERE id=? AND user_id=? AND tenant_id=?').get(fact.factId,userId,tenantId);
      if (!exists) throw new CandidateProfileError('VALIDATION','Every selected fact must belong to your account.');
    }
    this.store.db.prepare('DELETE FROM candidate_profile_facts WHERE profile_id=? AND user_id=? AND tenant_id=?').run(profileId,userId,tenantId);
    facts.forEach((fact,index) => this.store.db.prepare(`INSERT INTO candidate_profile_facts(profile_id,fact_id,user_id,tenant_id,presentation_override,presentation_verified,position,created_at)
      VALUES(?,?,?,?,?,0,?,?)`).run(profileId,fact.factId,userId,tenantId,fact.presentationOverride,index,now));
  }

  private replaceCvs(profileId: string,userId: string,tenantId: string,ids: string[],now: string) {
    for (const id of ids) if (!this.store.db.prepare('SELECT 1 FROM cv_documents WHERE id=? AND user_id=? AND tenant_id=?').get(id,userId,tenantId)) {
      throw new CandidateProfileError('VALIDATION','Every selected CV must belong to your account.');
    }
    this.store.db.prepare('DELETE FROM candidate_profile_cv_documents WHERE profile_id=? AND user_id=? AND tenant_id=?').run(profileId,userId,tenantId);
    ids.forEach((id,index) => this.store.db.prepare(`INSERT INTO candidate_profile_cv_documents(profile_id,document_id,user_id,tenant_id,position,is_primary,created_at)
      VALUES(?,?,?,?,?,?,?)`).run(profileId,id,userId,tenantId,index,index===0?1:0,now));
  }

  private writeVersion(profileId: string,userId: string,tenantId: string,version: number) {
    const profile = this.store.db.prepare('SELECT name,summary FROM candidate_profiles WHERE id=? AND user_id=? AND tenant_id=?').get(profileId,userId,tenantId) as {name:string;summary:string|null};
    const facts = this.store.db.prepare(`SELECT f.id,f.fact_key AS key,f.fact_value AS value,f.source,f.verified,
      pf.presentation_override AS presentationOverride,pf.presentation_verified AS presentationVerified
      FROM candidate_profile_facts pf JOIN profile_facts f ON f.id=pf.fact_id AND f.user_id=pf.user_id AND f.tenant_id=pf.tenant_id
      WHERE pf.profile_id=? AND pf.user_id=? AND pf.tenant_id=? ORDER BY pf.position`).all(profileId,userId,tenantId) as any[];
    const cvs = this.store.db.prepare(`SELECT c.id,c.original_name AS originalName,c.mime_type AS mimeType,c.size_bytes AS sizeBytes,c.sha256,c.scan_status AS scanStatus
      FROM candidate_profile_cv_documents pc JOIN cv_documents c ON c.id=pc.document_id AND c.user_id=pc.user_id AND c.tenant_id=pc.tenant_id
      WHERE pc.profile_id=? AND pc.user_id=? AND pc.tenant_id=? ORDER BY pc.position`).all(profileId,userId,tenantId) as any[];
    const snapshot: ProfileSnapshot = { profileId,name:profile.name,summary:profile.summary,version,
      facts:facts.map((fact) => ({...fact,canonicalValue:fact.value,presentationVerified:fact.presentationVerified===1})),cvDocuments:cvs };
    this.store.db.prepare('INSERT INTO candidate_profile_versions(profile_id,version,snapshot_json,created_by_user_id,created_at) VALUES(?,?,?,?,?)')
      .run(profileId,version,JSON.stringify(snapshot),userId,new Date().toISOString());
  }

  private readVersion(profileId: string,version: number): ProfileSnapshot {
    const row = this.store.db.prepare('SELECT snapshot_json AS snapshotJson FROM candidate_profile_versions WHERE profile_id=? AND version=?').get(profileId,version) as {snapshotJson:string}|undefined;
    if (!row) throw new CandidateProfileError('CONFLICT','Candidate profile version snapshot is missing.');
    return JSON.parse(row.snapshotJson) as ProfileSnapshot;
  }

  private bumpVersion(profileId:string,userId:string,tenantId:string) {
    const row=this.store.db.prepare('SELECT version FROM candidate_profiles WHERE id=? AND user_id=? AND tenant_id=?').get(profileId,userId,tenantId) as {version:number}|undefined;
    if(!row) throw new CandidateProfileError('NOT_FOUND','Candidate profile not found.');
    const next=row.version+1;
    this.store.db.exec('BEGIN IMMEDIATE');
    try { this.store.db.prepare('UPDATE candidate_profiles SET version=?,updated_at=? WHERE id=? AND user_id=? AND tenant_id=?').run(next,new Date().toISOString(),profileId,userId,tenantId); this.writeVersion(profileId,userId,tenantId,next); this.store.db.exec('COMMIT'); }
    catch(error){try{this.store.db.exec('ROLLBACK');}catch{}throw error;}
  }

  private mapWriteError(error: unknown): Error {
    if (error instanceof CandidateProfileError) return error;
    if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) return new CandidateProfileError('CONFLICT','A candidate profile with this name already exists.');
    return error instanceof Error ? error : new Error('Candidate profile write failed.');
  }
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new CandidateProfileError('VALIDATION', `Invalid ${field}: expected 1-${max} characters.`);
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
    return { factId, presentationOverride: typeof override === 'string' && override.trim() ? override.trim() : null };
  });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { InstantApplyService } from '../packages/instant-apply/src/instant-apply-service.ts';
import { CandidateProfileError, CandidateProfileService } from '../packages/candidate-profiles/src/candidate-profile-service.ts';

function addFact(store: SqliteStore, userId: string, tenantId: string, key: string, value: string, verified = 1) {
  const id = randomUUID();
  const now = new Date().toISOString();
  store.db.prepare(`INSERT INTO profile_facts(id,user_id,tenant_id,fact_key,fact_value,source,verified,created_at,updated_at)
    VALUES(?,?,?,?,?,'candidate_confirmed',?,?,?)`).run(id,userId,tenantId,key,value,verified,now,now);
  return id;
}

test('shared facts can belong to multiple profiles without duplicating canonical values', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const auth = new AuthService(store);
    const account = await auth.register('profile-owner@example.test','correct-horse-battery-50');
    const factId = addFact(store,account.userId,account.tenantId,'skills','TypeScript, Node.js');
    const profiles = new CandidateProfileService(store);
    const frontend = profiles.create(account.userId,account.tenantId,{name:'Frontend Engineer',facts:[{factId}],cvDocumentIds:[]});
    const backend = profiles.create(account.userId,account.tenantId,{name:'Backend Engineer',facts:[{factId,presentationOverride:'Built typed Node.js API services'}],cvDocumentIds:[]});
    assert.equal(frontend.facts.length,1);
    assert.equal(backend.facts.length,1);
    assert.equal(backend.facts[0].canonicalValue,'TypeScript, Node.js');
    assert.equal(backend.facts[0].presentationVerified,false);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM profile_facts WHERE id=?').get(factId)?.count,1);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM candidate_profile_facts WHERE fact_id=?').get(factId)?.count,2);
  } finally { store.close(); }
});

test('profile versions and session snapshots are immutable; only confirmed presentation is used', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const auth = new AuthService(store);
    const account = await auth.register('snapshot-owner@example.test','correct-horse-battery-51');
    const factId = addFact(store,account.userId,account.tenantId,'experience','Built internal dashboards');
    const profiles = new CandidateProfileService(store);
    const profile = profiles.create(account.userId,account.tenantId,{name:'Business Analyst',facts:[{factId,presentationOverride:'Translated operational needs into dashboard requirements'}],cvDocumentIds:[]});
    const firstVersion = profile.version;
    profiles.confirmPresentation(account.userId,account.tenantId,profile.id,factId);
    const confirmed = profiles.get(account.userId,account.tenantId,profile.id);
    assert.equal(confirmed.version,firstVersion+1);
    assert.equal(confirmed.facts[0].presentationVerified,true);

    const instant = new InstantApplyService(store,{
      validateUrl:async (value)=>new URL(value),
      extract:async (sourceUrl)=>({method:'JSON_LD',contentHash:'profile-test-hash',job:{title:'Analyst',company:'Example',location:'Remote',description:'Analyse business systems.',employmentType:'FULL_TIME',datePosted:null,requirements:['Dashboard analysis'],sourceUrl,finalUrl:sourceUrl}})
    });
    const intake=await instant.createIntake(account.userId,account.tenantId,'https://jobs.example.test/analyst','profile-snapshot-1','1');
    await instant.processPending();
    const selected=profiles.selectForSession(account.userId,account.tenantId,intake.session.id,profile.id);
    assert.equal(selected.profileVersion,confirmed.version);
    assert.equal(profiles.getSessionFacts(account.userId,account.tenantId,intake.session.id)[0].value,'Translated operational needs into dashboard requirements');

    profiles.update(account.userId,account.tenantId,profile.id,{facts:[]});
    assert.equal(profiles.get(account.userId,account.tenantId,profile.id).facts.length,0);
    assert.equal(profiles.getSessionFacts(account.userId,account.tenantId,intake.session.id).length,1,'a previous job keeps its exact fact snapshot');
    assert.equal(profiles.getSessionProfile(account.userId,account.tenantId,intake.session.id)?.version,confirmed.version);
  } finally { store.close(); }
});

test('generation requires global opt-in, per-job allowlist, expiry/revocation and a material budget', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const auth = new AuthService(store);
    const account = await auth.register('generation-owner@example.test','correct-horse-battery-52');
    const factId = addFact(store,account.userId,account.tenantId,'skills','SQL');
    const profiles = new CandidateProfileService(store);
    const profile = profiles.create(account.userId,account.tenantId,{name:'Data Analyst',facts:[{factId}],cvDocumentIds:[]});
    const instant = new InstantApplyService(store,{
      validateUrl:async (value)=>new URL(value),
      extract:async (sourceUrl)=>({method:'JSON_LD',contentHash:'generation-test-hash',job:{title:'Analyst',company:'Example',location:'Remote',description:'Use SQL.',employmentType:'FULL_TIME',datePosted:null,requirements:['SQL'],sourceUrl,finalUrl:sourceUrl}})
    });
    const intake=await instant.createIntake(account.userId,account.tenantId,'https://jobs.example.test/data','generation-session-1','1');
    await instant.processPending();
    profiles.selectForSession(account.userId,account.tenantId,intake.session.id,profile.id);
    assert.equal(profiles.getGenerationPreference(account.userId,account.tenantId).enabled,false);
    assert.throws(()=>profiles.assertCanGenerate(account.userId,account.tenantId,intake.session.id,'COVER_LETTER'),
      (error:unknown)=>error instanceof CandidateProfileError&&error.code==='GENERATION_DISABLED');
    profiles.setGenerationPreference(account.userId,account.tenantId,{enabled:true,maxMaterialsPerJob:1});
    const consent=profiles.grantGenerationConsent(account.userId,account.tenantId,intake.session.id,{materialTypes:['COVER_LETTER'],maxMaterials:1});
    assert.ok(profiles.assertCanGenerate(account.userId,account.tenantId,intake.session.id,'COVER_LETTER'));
    assert.throws(()=>profiles.assertCanGenerate(account.userId,account.tenantId,intake.session.id,'TAILORED_CV'),
      (error:unknown)=>error instanceof CandidateProfileError&&error.code==='CONSENT_REQUIRED');
    const now=new Date().toISOString();
    store.db.prepare(`INSERT INTO generated_materials(id,user_id,tenant_id,instant_apply_session_id,material_type,content,claims_json,warnings_json,review_status,
      profile_id,profile_version,generation_consent_id,material_version,source_fact_ids_json,created_at,updated_at)
      VALUES(?,?,?,?,'COVER_LETTER','draft','[]','[]','NEEDS_USER_REVIEW',?,?,?,1,'[]',?,?)`)
      .run(randomUUID(),account.userId,account.tenantId,intake.session.id,profile.id,consent.profileVersion,consent.id,now,now);
    assert.throws(()=>profiles.assertCanGenerate(account.userId,account.tenantId,intake.session.id,'COVER_LETTER'),
      (error:unknown)=>error instanceof CandidateProfileError&&error.code==='BUDGET_EXHAUSTED');
    profiles.revokeGenerationConsent(account.userId,account.tenantId,intake.session.id);
    assert.throws(()=>profiles.assertCanGenerate(account.userId,account.tenantId,intake.session.id,'COVER_LETTER'),
      (error:unknown)=>error instanceof CandidateProfileError&&error.code==='CONSENT_REQUIRED');
    profiles.setGenerationPreference(account.userId,account.tenantId,{enabled:false});
    assert.equal(profiles.getGenerationPreference(account.userId,account.tenantId).enabled,false);
  } finally { store.close(); }
});

test('profile cannot select another user or tenant fact', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const auth = new AuthService(store);
    const owner = await auth.register('owner@example.test','correct-horse-battery-53');
    const other = await auth.register('other@example.test','correct-horse-battery-54');
    const otherFact = addFact(store,other.userId,other.tenantId,'employment','Other candidate history');
    const profiles = new CandidateProfileService(store);
    assert.throws(()=>profiles.create(owner.userId,owner.tenantId,{name:'Invalid profile',facts:[{factId:otherFact}],cvDocumentIds:[]}),
      (error:unknown)=>error instanceof CandidateProfileError&&error.code==='VALIDATION');
    assert.equal(profiles.list(owner.userId,owner.tenantId).length,0);
  } finally { store.close(); }
});

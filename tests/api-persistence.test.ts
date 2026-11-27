import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { ApiPersistence, GenerationPolicyError } from '../packages/persistence/src/api-persistence.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';

async function setup() {
  const store = new SqliteStore(':memory:');
  const auth = new AuthService(store);
  const first = await auth.register('api-persistence-first@example.com', 'correct-horse-battery-42');
  const second = await auth.register('api-persistence-second@example.com', 'correct-horse-battery-43');
  const persistence = new ApiPersistence(store);
  return { store, persistence, first, second };
}

async function createSession(store: SqliteStore, userId: string, tenantId: string, id: string) {
  const now = new Date().toISOString();
  await store.execute(`INSERT INTO instant_apply_sessions
    (id,user_id,tenant_id,source_url,source_host,consent_policy_version,process_consent_at,status,created_at,updated_at)
    VALUES($1,$2,$3,'https://example.com/jobs/1','example.com','1',$4,'EXTRACTED',$4,$4)`,
    [id,userId,tenantId,now]);
}

test('API persistence enforces owner/tenant scope for profile facts, requirements and materials', async () => {
  const ctx = await setup();
  try {
    const now = new Date().toISOString();
    const fact = await ctx.persistence.upsertProfileFact({
      id: 'fact-first', userId: ctx.first.userId, tenantId: ctx.first.tenantId,
      key: 'typescript', value: 'production experience', source: 'user_provided', now,
    });
    assert.equal(fact?.id, 'fact-first');
    assert.equal((await ctx.persistence.listProfileFacts(ctx.first.userId, ctx.first.tenantId)).length, 1);
    assert.equal((await ctx.persistence.listProfileFacts(ctx.second.userId, ctx.second.tenantId)).length, 0);
    assert.equal(await ctx.persistence.confirmProfileFact('fact-first', ctx.second.userId, ctx.second.tenantId, now), undefined);

    await createSession(ctx.store, ctx.first.userId, ctx.first.tenantId, 'session-first');
    await assert.rejects(
      ctx.persistence.upsertRequirementAnswer({
        sessionId: 'session-first', index: 0, userId: ctx.second.userId, tenantId: ctx.second.tenantId,
        text: 'TypeScript', status: 'HAVE', factId: null, now,
      }),
      /not owned by this account/,
    );
    await ctx.persistence.upsertRequirementAnswer({
      sessionId: 'session-first', index: 0, userId: ctx.first.userId, tenantId: ctx.first.tenantId,
      text: 'TypeScript', status: 'HAVE', factId: 'fact-first', now,
    });
    assert.equal((await ctx.persistence.listRequirementAnswers('session-first', ctx.first.userId, ctx.first.tenantId)).length, 1);
    assert.equal((await ctx.persistence.listRequirementAnswers('session-first', ctx.second.userId, ctx.second.tenantId)).length, 0);

    const materialId = await ctx.persistence.saveMaterial({
      id: 'material-first', userId: ctx.first.userId, tenantId: ctx.first.tenantId,
      instantApplySessionId: 'session-first', type: 'COVER_LETTER', content: 'Draft',
      claims: [], warnings: [],
    });
    assert.equal(materialId, 'material-first');
    assert.equal((await ctx.persistence.listMaterials(ctx.first.userId, ctx.first.tenantId)).length, 1);
    assert.equal((await ctx.persistence.listMaterials(ctx.second.userId, ctx.second.tenantId)).length, 0);
    assert.equal(await ctx.persistence.updateMaterialReview(materialId, ctx.second.userId, ctx.second.tenantId, 'APPROVED', now), false);
    await assert.rejects(
      ctx.persistence.saveMaterial({
        userId: ctx.second.userId, tenantId: ctx.second.tenantId, instantApplySessionId: 'session-first',
        type: 'COVER_LETTER', content: 'Cross-tenant write', claims: [], warnings: [],
      }),
      /not owned by this account/,
    );

    await assert.rejects(
      ctx.persistence.saveMaterial({
        userId: ctx.first.userId, tenantId: ctx.first.tenantId, instantApplySessionId: 'session-first',
        type: 'INVALID' as 'COVER_LETTER', content: 'Invalid row', claims: [], warnings: [],
      }),
    );
    assert.equal((await ctx.persistence.listMaterials(ctx.first.userId, ctx.first.tenantId)).length, 1);
  } finally {
    ctx.store.close();
  }
});

test('generation budget is enforced atomically under concurrent material writes', async () => {
  const ctx = await setup();
  try {
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    await createSession(ctx.store, ctx.first.userId, ctx.first.tenantId, 'session-budget');
    await ctx.store.execute(`INSERT INTO candidate_profiles(id,user_id,tenant_id,name,summary,version,created_at,updated_at)
      VALUES($1,$2,$3,'Default',NULL,1,$4,$4)`, ['profile-budget',ctx.first.userId,ctx.first.tenantId,now]);
    await ctx.store.execute('UPDATE instant_apply_sessions SET candidate_profile_id=$1,candidate_profile_version=1 WHERE id=$2',
      ['profile-budget','session-budget']);
    await ctx.store.execute(`INSERT INTO generation_preferences(user_id,tenant_id,enabled,max_materials_per_job,updated_at)
      VALUES($1,$2,1,1,$3)`, [ctx.first.userId,ctx.first.tenantId,now]);
    await ctx.store.execute(`INSERT INTO generation_consents
      (id,session_id,profile_id,profile_version,user_id,tenant_id,material_types_json,max_materials,policy_version,granted_at,expires_at,revoked_at,created_at)
      VALUES($1,$2,$3,1,$4,$5,'["COVER_LETTER"]',1,'1',$6,$7,NULL,$6)`,
      ['consent-budget','session-budget','profile-budget',ctx.first.userId,ctx.first.tenantId,now,expiresAt]);

    const input = {
      userId: ctx.first.userId, tenantId: ctx.first.tenantId, instantApplySessionId: 'session-budget',
      type: 'COVER_LETTER' as const, content: 'A grounded draft', claims: [], warnings: [],
      provenance: { profileId: 'profile-budget', profileVersion: 1, generationConsentId: 'consent-budget', sourceFactIds: [], sourceCvDocumentId: null },
    };
    const results = await Promise.allSettled([
      ctx.persistence.saveMaterial({ ...input, id: 'budget-material-a' }),
      ctx.persistence.saveMaterial({ ...input, id: 'budget-material-b' }),
    ]);
    assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
    const rejected = results.find((item): item is PromiseRejectedResult => item.status === 'rejected');
    assert.ok(rejected);
    assert.ok(rejected.reason instanceof GenerationPolicyError);
    assert.equal(rejected.reason.code, 'BUDGET_EXHAUSTED');
    assert.equal((await ctx.persistence.listMaterials(ctx.first.userId, ctx.first.tenantId)).length, 1);
  } finally {
    ctx.store.close();
  }
});

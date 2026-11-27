import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthService } from '../packages/identity/src/auth-service.ts';
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';

const columns = (store: SqliteStore) => (store.db.prepare('PRAGMA table_info(generated_materials)').all() as Array<{ name: string; notnull: number }>);

test('009 and 011 upgrade a pre-IA-3 generated_materials table once and keep existing drafts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-009-'));
  const path = join(directory, 'test.sqlite');
  try {
    // Recreate the pre-009 shape: job_id NOT NULL, no session link.
    let store = new SqliteStore(path);
    const user = await new AuthService(store).register('owner@example.com', 'correct-horse-battery-42');
    const now = new Date().toISOString();
    store.db.prepare(`INSERT INTO job_sources (id,name,feed_url,permission_basis,attribution,allowed_hosts_json,enabled,created_at,updated_at)
      VALUES ('src','Fixture','https://feed.example/jobs','Test','Fixture','["feed.example"]',1,?,?)`).run(now, now);
    store.db.prepare(`INSERT INTO jobs (id,source_id,external_id,title,company,location,work_mode,description,apply_url,source_url,posted_at,first_seen_at,last_seen_at,content_hash,active)
      VALUES ('job-1','src','ext-1','Engineer','Example Co','Remote','REMOTE','TypeScript','https://a.example','https://a.example',?,?,?,'h',1)`).run(now, now, now);
    store.db.exec('DROP TABLE generated_materials');
    store.db.exec('DELETE FROM schema_migrations WHERE version IN (9, 11)');
    store.db.exec(readFileSync(new URL('../packages/persistence/migrations/003_matching_and_operations.sql', import.meta.url), 'utf8'));
    store.db.prepare(`INSERT INTO generated_materials(id,user_id,tenant_id,job_id,material_type,content,claims_json,warnings_json,review_status,created_at,updated_at)
      VALUES ('draft-1',?,?,'job-1','COVER_LETTER','Hello','[]','[]','APPROVED',?,?)`).run(user.userId, user.tenantId, now, now);
    assert.equal(columns(store).some((column) => column.name === 'instant_apply_session_id'), false);
    store.close();

    store = new SqliteStore(path);
    const upgraded = columns(store);
    assert.ok(upgraded.some((column) => column.name === 'instant_apply_session_id'));
    assert.equal(upgraded.find((column) => column.name === 'job_id')!.notnull, 0);
    const kept = store.db.prepare("SELECT job_id AS jobId, review_status AS status FROM generated_materials WHERE id='draft-1'").get() as any;
    assert.deepEqual({ ...kept }, { jobId: 'job-1', status: 'APPROVED' });
    assert.throws(() => store.db.prepare(`INSERT INTO generated_materials(id,user_id,tenant_id,material_type,content,claims_json,warnings_json,created_at,updated_at)
      VALUES ('orphan',?,?,'COVER_LETTER','x','[]','[]',?,?)`).run(user.userId, user.tenantId, now, now), /CHECK constraint failed/);
    assert.equal((store.db.prepare('PRAGMA foreign_keys').get() as any).foreign_keys, 1, 'foreign keys are re-enabled after the rebuild');
    store.db.prepare(`INSERT INTO generated_materials(id,user_id,tenant_id,job_id,material_type,content,claims_json,warnings_json,created_at,updated_at)
      VALUES ('cv-1',?,?,'job-1','TAILORED_CV','CV','[]','[]',?,?)`).run(user.userId, user.tenantId, now, now);
    assert.throws(() => store.db.prepare(`INSERT INTO generated_materials(id,user_id,tenant_id,job_id,material_type,content,claims_json,warnings_json,created_at,updated_at)
      VALUES ('bad-type',?,?,'job-1','RESUME','x','[]','[]',?,?)`).run(user.userId, user.tenantId, now, now), /CHECK constraint failed/);
    store.close();

    store = new SqliteStore(path); // second startup must be a no-op
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM generated_materials').get() as any).n, 2);
    store.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

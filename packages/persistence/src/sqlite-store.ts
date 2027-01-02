import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DatabasePort, QueryExecutor, ExecuteResult } from './database-port.ts';

// better-sqlite3 is the supported production driver. node:sqlite is an explicit dev/test fallback.
const betterSqliteModule: any = await import('better-sqlite3').catch(() => null);

/** SQLite adapter for the accepted initial single-instance deployment. Never share its file across API replicas. */
export class SqliteStore implements DatabasePort {
  private operationTail: Promise<void> = Promise.resolve();
  readonly db: any;
  readonly dialect = 'sqlite' as const;
  readonly jobSearchIndex: boolean;

  constructor(filePath = process.env.JOBPILOT_DB_PATH || './.data/jobpilot.sqlite') {
    const absolutePath = filePath === ':memory:' ? ':memory:' : resolve(filePath);
    if (absolutePath !== ':memory:') mkdirSync(dirname(absolutePath), { recursive: true, mode: 0o700 });
    const useNodeSqlite = process.env.JOBPILOT_SQLITE_DRIVER === 'node' && process.env.NODE_ENV !== 'production';
    if (process.env.NODE_ENV === 'production' && (!betterSqliteModule?.default || process.env.JOBPILOT_SQLITE_DRIVER === 'node')) {
      throw new Error('better-sqlite3 must be installed and selected for production. The experimental node:sqlite fallback is development/test only.');
    }
    this.db = useNodeSqlite || !betterSqliteModule?.default
      ? new DatabaseSync(absolutePath)
      : new betterSqliteModule.default(absolutePath);
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(readFileSync(new URL('../migrations/001_initial.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/002_job_discovery.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/003_matching_and_operations.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/004_execution_preferences_and_consents.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/005_instant_apply_intake.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/006_extension_authorization.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/007_instant_apply_snapshots.sql', import.meta.url), 'utf8'));
    this.db.exec(readFileSync(new URL('../migrations/008_application_outcomes.sql', import.meta.url), 'utf8'));
    this.rebuildOnce(9, 'generated_materials', '009_materials_instant_apply_link.sql');
    this.db.exec(readFileSync(new URL('../migrations/010_instant_apply_requirement_answers.sql', import.meta.url), 'utf8'));
    this.rebuildOnce(11, 'generated_materials', '011_material_types.sql');
    this.applyOnce(12, '012_candidate_profiles_and_generation.sql');
    this.applyOnce(13, '013_prefill_rehearsals.sql');
    this.rebuildOnce(14, 'prefill_rehearsals', '014_autopilot.sql');
    this.applyOnce(15, '015_resume_profiles.sql');
    this.applyOnce(16, '016_billing_and_account.sql');
    this.applyOnce(17, '017_instant_apply_worker_queue.sql');
    this.applyOnce(18, '018_oauth_and_roles.sql');
    // The collector may add the dedupe columns before the API upgrades; then 019's ALTERs would fail, so only the
    // version is recorded (the collector already wrote exact keys).
    if (this.hasColumn('jobs', 'dedupe_key')) this.db.exec("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (19, CURRENT_TIMESTAMP)");
    this.applyOnce(19, '019_job_dedupe.sql');
    this.applyOnce(20, '020_recommendations.sql');
    this.applyOnce(21, '021_pipeline.sql');
    this.rebuildOnce(22, 'prefill_rehearsals', '022_prefill_adapters.sql');
    this.applyOnce(23, '023_fill_reviews.sql');
    for (const [column, definition] of [['pay_min', 'REAL'], ['pay_max', 'REAL'], ['pay_currency', 'TEXT'], ['pay_period', 'TEXT'], ['pay_source', 'TEXT']]) {
      this.ensureColumn('jobs', column, definition);
    }
    this.applyOnce(24, '024_job_pay.sql');
    this.applyOnce(25, '025_warm_intro.sql');
    this.applyOnce(26, '026_search_chat.sql');
    this.applyOnce(27, '027_service_heartbeats.sql');
    this.applyOnce(28, '028_terms_acceptance.sql');
    this.applyOnce(29, '029_match_suggestions.sql');
    // Indexed job search needs FTS5 with the trigram tokenizer (SQLite 3.34+, in every supported build). If a build
    // lacks it, the migration is skipped and search keeps scanning: slower, same results.
    this.jobSearchIndex = this.supportsTrigramSearch();
    if (this.jobSearchIndex) this.applyOnce(30, '030_job_search_index.sql');
    this.applyOnce(31, '031_superadmin_role.sql');
    this.applyOnce(32, '032_support_access_and_agents.sql');
    this.applyOnce(33, '033_ai_call_usage.sql');
    this.rebuildOnce(34, 'prefill_rehearsals', '034_approved_submit.sql');
    this.applyOnce(35, '035_remote_apply.sql');
    // 036 was used only by an unreleased branch; databases that ran it would skip a new 036.
    this.applyOnce(37, '037_own_ai_keys.sql');
    this.applyOnce(38, '038_step_chooser_agent.sql');
    this.applyOnce(39, '039_source_suggestions.sql');
    this.applyOnce(40, '040_cv_pdf_copies.sql');
    this.applyOnce(41, '041_company_details.sql');
    this.applyOnce(42, '042_daily_digest.sql');
    this.applyOnce(43, '043_auto_submit.sql');
    this.applyOnce(44, '044_cv_rewordings.sql');
    this.applyOnce(45, '045_local_searches.sql');
    this.applyOnce(46, '046_job_embeddings.sql');
    this.applyOnce(47, '047_worker_role_heartbeats.sql');
    this.applyOnce(48, '048_ai_answer_cache.sql');
    this.applyOnce(49, '049_fair_queues.sql');
    this.applyOnce(50, '050_opportunities.sql');
    // Lightweight forward migration for databases created by earlier JobPilot phase builds.
    this.ensureColumn('users', 'email_verified_at', 'TEXT');
    this.ensureColumn('cv_documents', 'scan_status', "TEXT NOT NULL DEFAULT 'PENDING'");
    this.ensureColumn('job_sources', 'terms_url', 'TEXT');
    this.ensureColumn('job_sources', 'terms_reviewed_at', 'TEXT');
    this.ensureColumn('job_sources', 'min_interval_seconds', 'INTEGER NOT NULL DEFAULT 300');
    this.ensureColumn('job_sources', 'retention_days', 'INTEGER NOT NULL DEFAULT 30');
    this.ensureColumn('job_sources', 'max_response_bytes', 'INTEGER NOT NULL DEFAULT 2000000');
    this.ensureColumn('job_sources', 'max_records_per_response', 'INTEGER NOT NULL DEFAULT 500');
    const now = new Date().toISOString();
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM account_tokens WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM oauth_login_states WHERE expires_at <= ?').run(now);
    this.db.prepare('DELETE FROM rate_limit_buckets WHERE window_started_at < ?').run(Date.now() - 24 * 60 * 60_000);
  }

  async consumeRateLimit(key: string, limit: number, windowMs: number, now = Date.now()): Promise<boolean> {
    return this.transaction(async (tx) => {
      const row = await tx.queryOne<{ started: number; count: number }>(
        'SELECT window_started_at AS started, request_count AS count FROM rate_limit_buckets WHERE bucket_key = $1',
        [key],
      );
      if (!row || now - Number(row.started) >= windowMs) {
        await tx.execute(`INSERT INTO rate_limit_buckets(bucket_key,window_started_at,request_count)
          VALUES($1,$2,1) ON CONFLICT(bucket_key) DO UPDATE SET
          window_started_at=excluded.window_started_at,request_count=1`, [key,now]);
        return true;
      }
      if (Number(row.count) >= limit) return false;
      await tx.execute('UPDATE rate_limit_buckets SET request_count=request_count+1 WHERE bucket_key=$1',[key]);
      return true;
    });
  }

  async query<Row extends object = Record<string, unknown>>(statement: string, parameters: readonly unknown[] = []): Promise<Row[]> {
    const prepared = prepareSqliteQuery(statement, parameters);
    return this.withLock(() => this.db.prepare(prepared.statement).all(...prepared.parameters) as Row[]);
  }

  async queryOne<Row extends object = Record<string, unknown>>(statement: string, parameters: readonly unknown[] = []): Promise<Row | undefined> {
    const prepared = prepareSqliteQuery(statement, parameters);
    return this.withLock(() => this.db.prepare(prepared.statement).get(...prepared.parameters) as Row | undefined);
  }

  async execute(statement: string, parameters: readonly unknown[] = []): Promise<ExecuteResult> {
    return this.withLock(() => {
      const prepared = prepareSqliteQuery(statement, parameters);
      const result = this.db.prepare(prepared.statement).run(...prepared.parameters) as { changes: number };
      return { changes: Number(result.changes) };
    });
  }

  async executeScript(statement: string): Promise<void> {
    await this.withLock(() => this.db.exec(statement));
  }

  async transaction<T>(work: (transaction: QueryExecutor) => Promise<T>): Promise<T> {
    return this.withLock(async () => {
      this.db.exec('BEGIN IMMEDIATE');
      const transaction = new SqliteTransactionExecutor(this.db);
      try {
        const result = await work(transaction);
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        try { this.db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
        throw error;
      }
    });
  }

  private async withLock<T>(work: () => T | Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.operationTail;
    this.operationTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { return await work(); } finally { release(); }
  }

  close(): void { this.db.close(); }

  private hasColumn(table: string, column: string): boolean {
    return (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((item) => item.name === column);
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    if (!this.hasColumn(table, column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  // Forward migrations with ALTER TABLE are applied once under a write lock.
  private supportsTrigramSearch(): boolean {
    try {
      this.db.exec("CREATE VIRTUAL TABLE temp.trigram_probe USING fts5(x, tokenize = 'trigram', detail = none); DROP TABLE temp.trigram_probe");
      return true;
    } catch { return false; }
  }

  private applyOnce(version: number, migration: string): void {
    if (this.db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Re-check after acquiring the cross-process write lock; API and worker may start together.
      if (this.db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) {
        this.db.exec('COMMIT');
        return;
      }
      this.db.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
      this.db.exec('COMMIT');
    } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }

  // Table-rebuild migrations are not idempotent, so they run only until they record their schema_migrations version.
  private rebuildOnce(version: number, table: string, migration: string): void {
    if (this.db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
    this.db.exec('PRAGMA foreign_keys = OFF'); // must be outside the transaction; SQLite ignores it inside one
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        // Re-check under the write lock to make concurrent API/worker startup safe.
        if (this.db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) {
          this.db.exec('COMMIT');
          return;
        }
        this.db.exec(readFileSync(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
        const violations = this.db.prepare(`PRAGMA foreign_key_check(${table})`).all();
        if (violations.length) throw new Error(`${migration} would leave ${violations.length} foreign-key violation(s).`);
        this.db.exec('COMMIT');
      } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
    } finally { this.db.exec('PRAGMA foreign_keys = ON'); }
  }
}


class SqliteTransactionExecutor implements QueryExecutor {
  private readonly db: any;

  constructor(db: any) {
    this.db = db;
  }

  async query<Row extends object = Record<string, unknown>>(statement: string, parameters: readonly unknown[] = []): Promise<Row[]> {
    const prepared = prepareSqliteQuery(statement, parameters);
    return this.db.prepare(prepared.statement).all(...prepared.parameters) as Row[];
  }

  async queryOne<Row extends object = Record<string, unknown>>(statement: string, parameters: readonly unknown[] = []): Promise<Row | undefined> {
    const prepared = prepareSqliteQuery(statement, parameters);
    return this.db.prepare(prepared.statement).get(...prepared.parameters) as Row | undefined;
  }

  async execute(statement: string, parameters: readonly unknown[] = []): Promise<ExecuteResult> {
    const prepared = prepareSqliteQuery(statement, parameters);
    const result = this.db.prepare(prepared.statement).run(...prepared.parameters) as { changes: number };
    return { changes: Number(result.changes) };
  }

  async executeScript(statement: string): Promise<void> {
    this.db.exec(statement);
  }
}

function prepareSqliteQuery(statement: string, parameters: readonly unknown[]): { statement: string; parameters: unknown[] } {
  const values: unknown[] = [];
  const sqliteStatement = statement.replace(/\s+FOR UPDATE(?:\s+OF\s+[a-zA-Z_][\w]*)?(?:\s+SKIP LOCKED)?\b/gi, '').replace(/\$(\d+)/g, (_placeholder, index: string) => {
    const parameterIndex = Number(index) - 1;
    if (parameterIndex < 0 || parameterIndex >= parameters.length) {
      throw new Error('SQL placeholder has no matching parameter.');
    }
    values.push(parameters[parameterIndex]);
    return '?';
  });
  return {
    statement: sqliteStatement,
    parameters: values.map((value) => typeof value === 'boolean' ? Number(value) : value),
  };
}

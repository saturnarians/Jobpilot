import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DatabasePort, QueryExecutor, ExecuteResult } from './database-port.ts';

// better-sqlite3 is the supported production driver. node:sqlite is an explicit dev/test fallback.
const betterSqliteModule: any = await import('better-sqlite3').catch(() => null);

export interface StoredUser {
  id: string;
  email: string;
  passwordHash: string;
  tenantId: string;
  createdAt: string;
  emailVerifiedAt?: string | null;
}

export interface StoredSession {
  userId: string;
  tenantId: string;
  expiresAt: string;
}

/** Local development adapter. Production must use the PostgreSQL adapter/migrations before launch. */
export class SqliteStore implements DatabasePort {
  private operationTail: Promise<void> = Promise.resolve();
  readonly db: any;

  constructor(filePath = process.env.JOBPILOT_DB_PATH ?? './.data/jobpilot.sqlite') {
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
    this.db.prepare('DELETE FROM rate_limit_buckets WHERE window_started_at < ?').run(Date.now() - 24 * 60 * 60_000);
  }

  consumeRateLimit(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT window_started_at AS started, request_count AS count FROM rate_limit_buckets WHERE bucket_key = ?').get(key) as { started: number; count: number } | undefined;
      if (!row || now - row.started >= windowMs) {
        this.db.prepare("INSERT INTO rate_limit_buckets(bucket_key, window_started_at, request_count) VALUES (?, ?, 1) ON CONFLICT(bucket_key) DO UPDATE SET window_started_at = excluded.window_started_at, request_count = 1").run(key, now);
        this.db.exec('COMMIT');
        return true;
      }
      if (row.count >= limit) { this.db.exec('COMMIT'); return false; }
      this.db.prepare('UPDATE rate_limit_buckets SET request_count = request_count + 1 WHERE bucket_key = ?').run(key);
      this.db.exec('COMMIT');
      return true;
    } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }

  async query<Row extends object = Record<string, unknown>>(statement: string, parameters: readonly unknown[] = []): Promise<Row[]> {
    return this.withLock(() => this.db.prepare(toSqlitePlaceholders(statement)).all(...normalizeSqliteParameters(parameters)) as Row[]);
  }

  async queryOne<Row extends object = Record<string, unknown>>(statement: string, parameters: readonly unknown[] = []): Promise<Row | undefined> {
    return this.withLock(() => this.db.prepare(toSqlitePlaceholders(statement)).get(...normalizeSqliteParameters(parameters)) as Row | undefined);
  }

  async execute(statement: string, parameters: readonly unknown[] = []): Promise<ExecuteResult> {
    return this.withLock(() => {
      const result = this.db.prepare(toSqlitePlaceholders(statement)).run(...normalizeSqliteParameters(parameters)) as { changes: number };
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

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((item) => item.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }

  // Forward migrations with ALTER TABLE are applied once under a write lock.
  private applyOnce(version: number, migration: string): void {
    if (this.db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(version)) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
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
    return this.db.prepare(toSqlitePlaceholders(statement)).all(...normalizeSqliteParameters(parameters)) as Row[];
  }

  async queryOne<Row extends object = Record<string, unknown>>(statement: string, parameters: readonly unknown[] = []): Promise<Row | undefined> {
    return this.db.prepare(toSqlitePlaceholders(statement)).get(...normalizeSqliteParameters(parameters)) as Row | undefined;
  }

  async execute(statement: string, parameters: readonly unknown[] = []): Promise<ExecuteResult> {
    const result = this.db.prepare(toSqlitePlaceholders(statement)).run(...normalizeSqliteParameters(parameters)) as { changes: number };
    return { changes: Number(result.changes) };
  }

  async executeScript(statement: string): Promise<void> {
    this.db.exec(statement);
  }
}

function toSqlitePlaceholders(statement: string): string {
  return statement.replace(/\s+FOR UPDATE\b/gi, '').replace(/\$\d+/g, '?');
}


function normalizeSqliteParameters(parameters: readonly unknown[]): unknown[] {
  return parameters.map((value) => typeof value === 'boolean' ? Number(value) : value);
}

/**
 * PostgreSQL behind the same DatabasePort as SQLite (docs/operations/postgres.md). Chosen when DATABASE_URL is set
 * (open-database.ts). The app's SQL is the same for both; this adapter makes PostgreSQL answer it as SQLite does:
 *
 *   * COUNT(*), SUM() and BIGINT columns come back as numbers, not strings;
 *   * booleans are bound as 0/1 (the columns are 0/1 integers in both), undefined as NULL;
 *   * transactions are SERIALIZABLE and retried on a serialization conflict, so "read, then write" code is as safe as
 *     under SQLite's one-writer-at-a-time (a transaction must never call the network, as with SQLite);
 *   * the schema is migrated once, under an advisory lock, by whichever process starts first.
 */
import { readdirSync, readFileSync } from 'node:fs';
import postgres from 'postgres';
import type { DatabasePort, ExecuteResult, QueryExecutor } from './database-port.ts';

export interface PostgresOptions {
  maxConnections?: number;
  idleTimeoutSeconds?: number;
  connectTimeoutSeconds?: number;
}

const SCHEMA_VERSION = 49; // postgres/001_schema.sql equals SQLite's schema after migration 049
const RETRYABLE = new Set(['40001', '40P01']); // serialization failure, deadlock
const MAX_ATTEMPTS = 6;

const bindValue = (value: unknown): unknown => (value === undefined ? null : typeof value === 'boolean' ? Number(value) : value);

/**
 * One parameter per placeholder use, in order, as SQLite's adapter binds them (`$1` → `?`). Two reasons:
 *   * the app passes some parameters that only one branch of a query uses, and PostgreSQL refuses a parameter it
 *     cannot place;
 *   * PostgreSQL deduces one type per parameter, and the app reuses `$1` where it means different types (a BIGINT
 *     column here, `$1 = 0` there). Numbered per use, each gets the type of the place it is used.
 */
export function prepareStatement(statement: string, parameters: readonly unknown[]): { statement: string; parameters: unknown[] } {
  const values: unknown[] = [];
  const rewritten = statement.replace(/\$(\d+)/g, (_placeholder, index: string) => {
    const position = Number(index) - 1;
    if (position < 0 || position >= parameters.length) throw new Error('SQL placeholder has no matching parameter.');
    values.push(bindValue(parameters[position]));
    return `$${values.length}`;
  });
  return { statement: rewritten, parameters: values };
}

export class PostgresExecutor implements QueryExecutor {
  protected readonly client: postgres.Sql | postgres.TransactionSql;

  constructor(client: postgres.Sql | postgres.TransactionSql) {
    this.client = client;
  }

  async query<Row extends object = Record<string, unknown>>(statement: string, parameters: readonly unknown[] = []): Promise<Row[]> {
    // Static SQL and a separate bound-parameter array prevent value interpolation.
    const prepared = prepareStatement(statement, parameters);
    return [...await this.client.unsafe(prepared.statement, prepared.parameters as never[])] as unknown as Row[];
  }

  async queryOne<Row extends object = Record<string, unknown>>(statement: string, parameters: readonly unknown[] = []): Promise<Row | undefined> {
    return (await this.query<Row>(statement, parameters))[0];
  }

  async execute(statement: string, parameters: readonly unknown[] = []): Promise<ExecuteResult> {
    const prepared = prepareStatement(statement, parameters);
    const result = await this.client.unsafe(prepared.statement, prepared.parameters as never[]);
    return { changes: Number(result.count ?? 0) };
  }

  async executeScript(statement: string): Promise<void> {
    // Migration scripts are repository-owned SQL files, never user-provided input.
    await this.client.unsafe(statement).simple();
  }
}

export class PostgresDatabase extends PostgresExecutor implements DatabasePort {
  readonly dialect = 'postgres' as const;
  /** Job search uses trigram indexes on the jobs table itself (001_schema.sql), not a separate search table. */
  readonly jobSearchIndex = false;
  private readonly pool: postgres.Sql;

  constructor(connectionString = process.env.DATABASE_URL, options: PostgresOptions = {}) {
    if (!connectionString) throw new Error('DATABASE_URL is required when PostgreSQL is selected.');
    const maxConnections = options.maxConnections ?? 10;
    if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 100) {
      throw new Error('PostgreSQL maxConnections must be an integer between 1 and 100.');
    }
    const pool = postgres(connectionString, {
      max: maxConnections,
      idle_timeout: options.idleTimeoutSeconds ?? 20,
      connect_timeout: options.connectTimeoutSeconds ?? 10,
      prepare: false,
      onnotice: () => {},
      // Numbers as numbers, as SQLite returns them: BIGINT (20) and NUMERIC (1700, e.g. SUM) would be strings.
      // Values stay well inside 2^53 (counts, milliseconds, money in minor units).
      types: {
        bigint: { to: 20, from: [20], serialize: (value: number | bigint) => String(value), parse: (value: string) => Number(value) },
        numeric: { to: 1700, from: [1700], serialize: (value: number) => String(value), parse: (value: string) => Number(value) },
      },
    });
    super(pool);
    this.pool = pool;
  }

  async transaction<T>(work: (transaction: QueryExecutor) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.pool.begin('isolation level serializable', (client) => work(new PostgresExecutor(client))) as T;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (!code || !RETRYABLE.has(code) || attempt >= MAX_ATTEMPTS) throw error;
        // Another transaction touched the same rows first: wait a little (more each time, with jitter) and redo it.
        await new Promise((done) => setTimeout(done, Math.random() * 10 * 2 ** attempt));
      }
    }
  }

  async consumeRateLimit(key: string, limit: number, windowMs: number, now = Date.now()): Promise<boolean> {
    const row = await this.queryOne<{ requestCount: number }>(`INSERT INTO rate_limit_buckets(bucket_key,window_started_at,request_count)
      VALUES($1,$2::bigint,1) ON CONFLICT(bucket_key) DO UPDATE SET
      window_started_at=CASE WHEN $2::bigint-rate_limit_buckets.window_started_at >= $3::bigint THEN $2::bigint ELSE rate_limit_buckets.window_started_at END,
      request_count=CASE WHEN $2::bigint-rate_limit_buckets.window_started_at >= $3::bigint THEN 1
        WHEN rate_limit_buckets.request_count <= $4::bigint THEN rate_limit_buckets.request_count+1
        ELSE rate_limit_buckets.request_count END
      RETURNING request_count AS "requestCount"`, [key, now, windowMs, limit]);
    return Number(row?.requestCount ?? limit + 1) <= limit;
  }

  async healthCheck(): Promise<boolean> {
    return (await this.queryOne<{ ok: number }>('SELECT 1 AS ok'))?.ok === 1;
  }

  /**
   * Brings the schema up to date: 001_schema.sql on an empty database, then every numbered file after it in order
   * (050_… onwards). Several processes may start at once; an advisory lock lets one migrate while the rest wait.
   * Returns the versions applied.
   */
  async migrate(directory = new URL('../postgres/', import.meta.url)): Promise<number[]> {
    const applied: number[] = [];
    await this.pool.begin(async (client) => {
      await client.unsafe('SELECT pg_advisory_xact_lock(74797)'); // any fixed number: "JobPilot migrations"
      await client.unsafe('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
      const done = new Set((await client.unsafe('SELECT version FROM schema_migrations')).map((row) => Number(row.version)));
      if (done.size && !done.has(SCHEMA_VERSION)) {
        throw new Error('This PostgreSQL database has the old partial schema (before 2027-01). Create an empty database and run the SQLite → PostgreSQL copy (docs/operations/postgres.md).');
      }
      const files = readdirSync(directory).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort();
      for (const name of files) {
        const version = Number(name.slice(0, 3));
        const first = version === 1;
        if (first ? done.has(SCHEMA_VERSION) : done.has(version)) continue;
        await client.unsafe(readFileSync(new URL(name, directory), 'utf8')).simple();
        if (!first) await client.unsafe("INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING", [version, new Date().toISOString()]);
        applied.push(first ? SCHEMA_VERSION : version);
      }
    });
    return applied;
  }

  /** Expired sign-in rows, as SQLite's store clears when it opens. */
  async purgeExpired(now = new Date()): Promise<void> {
    const iso = now.toISOString();
    await this.execute('DELETE FROM sessions WHERE expires_at <= $1', [iso]);
    await this.execute('DELETE FROM account_tokens WHERE expires_at <= $1', [iso]);
    await this.execute('DELETE FROM oauth_login_states WHERE expires_at <= $1', [iso]);
    await this.execute('DELETE FROM rate_limit_buckets WHERE window_started_at < $1', [now.getTime() - 24 * 60 * 60_000]);
  }

  async close(): Promise<void> {
    await this.pool.end({ timeout: 5 });
  }
}

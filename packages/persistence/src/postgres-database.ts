import postgres from 'postgres';
import type { DatabasePort, ExecuteResult, QueryExecutor } from './database-port.ts';

export interface PostgresOptions {
  maxConnections?: number;
  idleTimeoutSeconds?: number;
  connectTimeoutSeconds?: number;
}

/** Async PostgreSQL persistence primitive. Domain services migrate to this port in M4.2. */
export class PostgresExecutor implements QueryExecutor {
  protected readonly client: any;

  constructor(client: any) {
    this.client = client;
  }

  async query<Row extends Record<string, unknown> = Record<string, unknown>>(
    statement: string,
    parameters: readonly unknown[] = [],
  ): Promise<Row[]> {
    // Static SQL and a separate bound-parameter array prevent value interpolation.
    const result = await this.client.unsafe(statement, [...parameters]);
    return result as unknown as Row[];
  }

  async executeScript(statement: string): Promise<void> {
    // Migration scripts are repository-owned SQL files, never user-provided input.
    await this.client.unsafe(statement);
  }

  async queryOne<Row extends Record<string, unknown> = Record<string, unknown>>(
    statement: string,
    parameters: readonly unknown[] = [],
  ): Promise<Row | undefined> {
    const rows = await this.query<Row>(statement, parameters);
    return rows[0];
  }

  async execute(statement: string, parameters: readonly unknown[] = []): Promise<ExecuteResult> {
    const result = await this.client.unsafe(statement, [...parameters]);
    return { changes: Number(result.count ?? result.length ?? 0) };
  }
}

/**
 * PostgreSQL connection pool and transaction boundary.
 * Keep this asynchronous: never emulate SQLite's synchronous API over a network driver.
 */
export class PostgresDatabase extends PostgresExecutor implements DatabasePort {
  private readonly pool: ReturnType<typeof postgres>;

  constructor(connectionString = process.env.DATABASE_URL, options: PostgresOptions = {}) {
    if (!connectionString) throw new Error('DATABASE_URL is required when PostgreSQL is selected.');
    const maxConnections = options.maxConnections ?? 10;
    if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 50) {
      throw new Error('PostgreSQL maxConnections must be an integer between 1 and 50.');
    }

    const pool = postgres(connectionString, {
      max: maxConnections,
      idle_timeout: options.idleTimeoutSeconds ?? 20,
      connect_timeout: options.connectTimeoutSeconds ?? 10,
      prepare: false,
      onnotice: () => {},
    });
    super(pool);
    this.pool = pool;
  }

  async transaction<T>(work: (transaction: QueryExecutor) => Promise<T>): Promise<T> {
    return this.pool.begin(async (client) => work(new PostgresExecutor(client)));
  }

  async healthCheck(): Promise<boolean> {
    const rows = await this.query<{ ok: number }>('SELECT 1 AS ok');
    return rows[0]?.ok === 1;
  }

  async applyBaseline(sqlText: string, version = 12): Promise<boolean> {
    return this.transaction(async (tx) => {
      await tx.query('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
      const applied = await tx.query<{ version: number }>(
        'SELECT version FROM schema_migrations WHERE version = $1',
        [version],
      );
      if (applied.length > 0) return false;
      await tx.executeScript(sqlText);
      return true;
    });
  }

  async close(): Promise<void> {
    await this.pool.end({ timeout: 5 });
  }
}

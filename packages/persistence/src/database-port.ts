export interface ExecuteResult {
  changes: number;
}

/** Operations available inside a database transaction. */
export interface QueryExecutor {
  query<Row extends object = Record<string, unknown>>(
    statement: string,
    parameters?: readonly unknown[],
  ): Promise<Row[]>;
  queryOne<Row extends object = Record<string, unknown>>(
    statement: string,
    parameters?: readonly unknown[],
  ): Promise<Row | undefined>;
  execute(statement: string, parameters?: readonly unknown[]): Promise<ExecuteResult>;
  executeScript(statement: string): Promise<void>;
}

/** Async persistence port shared by PostgreSQL and SQLite adapters. */
export interface DatabasePort extends QueryExecutor {
  /** Which database answers: the SQL is shared; the few dialect-specific parts (vector search) branch on this. */
  readonly dialect?: 'sqlite' | 'postgres';
  /**
   * True when the job_search trigram index (migration 030, SQLite FTS5) exists and is kept current by triggers.
   * Job search then narrows candidates through it. PostgreSQL does not need it: trigram indexes on the jobs table
   * answer the same LIKE matches directly (postgres/001_schema.sql).
   */
  readonly jobSearchIndex?: boolean;
  transaction<T>(work: (transaction: QueryExecutor) => Promise<T>): Promise<T>;
  consumeRateLimit(key: string, limit: number, windowMs: number, now?: number): Promise<boolean>;
}

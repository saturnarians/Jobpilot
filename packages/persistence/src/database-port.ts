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
  transaction<T>(work: (transaction: QueryExecutor) => Promise<T>): Promise<T>;
  consumeRateLimit(key: string, limit: number, windowMs: number, now?: number): Promise<boolean>;
}

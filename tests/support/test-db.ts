/**
 * A test's view of the database a started API uses (SQLite or PostgreSQL, start-api.ts), with the verbs tests used
 * with node:sqlite: run / get / all with `?` placeholders, exec for a script, and the columns of a table.
 */
import type { AppDatabase } from '../../packages/persistence/src/open-database.ts';

export interface TestDb {
  readonly store: AppDatabase;
  readonly postgres: boolean;
  run(sql: string, ...values: unknown[]): Promise<number>;
  get<Row = Record<string, unknown>>(sql: string, ...values: unknown[]): Promise<Row | undefined>;
  all<Row = Record<string, unknown>>(sql: string, ...values: unknown[]): Promise<Row[]>;
  exec(script: string): Promise<void>;
  columns(table: string): Promise<string[]>;
  /** Runs `work` with foreign keys not checked (fixtures that point at rows the test does not create). */
  withoutForeignKeys(work: () => Promise<void>): Promise<void>;
  close(): Promise<void>;
}

/** `?` placeholders (outside quotes) → `$1`, `$2`, … for the database port. */
const numbered = (sql: string) => { let n = 0; return sql.replace(/'(?:[^']|'')*'|\?/g, (match) => (match === '?' ? `$${++n}` : match)); };

export async function testDb(api: { database: () => Promise<AppDatabase> }): Promise<TestDb> {
  const store = await api.database();
  const postgres = store.dialect === 'postgres';
  return {
    store, postgres,
    run: async (sql, ...values) => (await store.execute(numbered(sql), values)).changes,
    get: async (sql, ...values) => await store.queryOne(numbered(sql), values) as never,
    all: async (sql, ...values) => await store.query(numbered(sql), values) as never,
    exec: (script) => store.executeScript(script),
    columns: async (table) => (await store.query<{ name: string }>(postgres
      ? 'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position'
      : `PRAGMA table_info(${table})`, postgres ? [table] : [])).map((column) => column.name),
    withoutForeignKeys: async (work) => {
      // PostgreSQL: the test connects as the server's owner, so it may skip constraint triggers for its own session.
      await store.executeScript(postgres ? 'SET session_replication_role = replica' : 'PRAGMA foreign_keys = OFF');
      try { await work(); } finally { await store.executeScript(postgres ? 'SET session_replication_role = DEFAULT' : 'PRAGMA foreign_keys = ON'); }
    },
    close: async () => { await store.close(); },
  };
}

/**
 * Data export and account deletion (docs/features/account-data.md).
 *
 * Export: every row the user owns, from every table with a user_id column, minus secrets (password and
 * token hashes, extension codes, Paystack's cancel token) and bulky screenshots; sensitive answers are
 * decrypted for their owner; CV files are included as base64.
 *
 * Deletion: one SQLite transaction removes every user-owned row (with foreign-key checks deferred to
 * commit), the user and, when it has no other members, their tenant. CV files are removed after commit.
 * Table discovery reads the catalogue of whichever database runs (SQLite's, or information_schema on PostgreSQL).
 */
import type { DatabasePort } from '../../persistence/src/database-port.ts';

/** Tables that are credentials or infrastructure, never exported. They are still deleted. */
const NOT_EXPORTED = new Set(['sessions', 'account_tokens', 'extension_access_tokens', 'extension_authorization_codes', 'billing_checkouts',
  'api_tokens', 'telegram_link_codes']);
/** Columns never exported from any table. */
const SECRET_COLUMN = /password|token|code_hash|pkce|nonce|screenshot_base64|api_key/i;
/** Tables keyed only through a parent row the user owns. */
const CHILD_TABLES: Array<{ table: string; column: string; parent: string }> = [
  { table: 'instant_apply_outbox', column: 'session_id', parent: 'SELECT id FROM instant_apply_sessions WHERE user_id=$1' },
  { table: 'instant_apply_snapshots', column: 'session_id', parent: 'SELECT id FROM instant_apply_sessions WHERE user_id=$1' },
  { table: 'candidate_profile_versions', column: 'profile_id', parent: 'SELECT id FROM candidate_profiles WHERE user_id=$1' },
];

export interface AccountDataDependencies {
  /** Decrypted saved answers for the owner. */
  answers: (userId: string, tenantId: string) => Promise<unknown[]>;
  /** CV file bytes for export. */
  readCv: (storageKey: string) => Buffer | null;
  /** Removes CV files after the database deletion commits. */
  removeCv: (storageKey: string) => void;
  /** Stops billing before data is removed; must not throw. */
  cancelBilling: (userId: string, tenantId: string) => Promise<void>;
}

export class AccountDataService {
  private readonly database: DatabasePort;
  private readonly deps: AccountDataDependencies;
  constructor(database: DatabasePort, deps: AccountDataDependencies) { this.database = database; this.deps = deps; }

  private async userTables(): Promise<Array<{ table: string; columns: string[] }>> {
    // Every table with a user_id column holds that user's rows. PostgreSQL lists them in information_schema; SQLite
    // in sqlite_master, where virtual tables (search indexes, never user rows) are left out.
    const pg = this.database.dialect === 'postgres';
    const tables = await this.database.query<{ name: string }>(pg
      ? "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name"
      : "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name");
    const out: Array<{ table: string; columns: string[] }> = [];
    for (const { name } of tables) {
      if (!/^[a-z_]+$/.test(name) || name === 'users') continue;
      const columns = (await this.database.query<{ name: string }>(pg
        ? 'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position'
        : `PRAGMA table_info(${name})`, pg ? [name] : [])).map((column) => column.name);
      if (columns.includes('user_id')) out.push({ table: name, columns });
    }
    return out;
  }

  async export(userId: string, tenantId: string): Promise<Record<string, unknown>> {
    const user = await this.database.queryOne<{ email: string; createdAt: string; emailVerifiedAt: string | null }>(
      'SELECT email,created_at AS "createdAt",email_verified_at AS "emailVerifiedAt" FROM users WHERE id=$1 AND tenant_id=$2', [userId, tenantId]);
    if (!user) throw new Error('NOT_FOUND');
    const data: Record<string, unknown> = {};
    for (const { table, columns } of await this.userTables()) {
      if (NOT_EXPORTED.has(table) || table === 'application_answers') continue;
      const visible = columns.filter((column) => !SECRET_COLUMN.test(column));
      const rows = await this.database.query(`SELECT ${visible.join(',')} FROM ${table} WHERE user_id=$1`, [userId]);
      if (rows.length) data[table] = rows;
    }
    data.application_answers = await this.deps.answers(userId, tenantId);
    const cvs = await this.database.query<{ id: string; originalName: string; mimeType: string; storageKey: string }>(
      'SELECT id,original_name AS "originalName",mime_type AS "mimeType",storage_key AS "storageKey" FROM cv_documents WHERE user_id=$1', [userId]);
    data.cv_files = cvs.map((cv) => ({ id: cv.id, originalName: cv.originalName, mimeType: cv.mimeType, base64: this.deps.readCv(cv.storageKey)?.toString('base64') ?? null }));
    return {
      format: 'jobpilot-account-export', version: 1, exportedAt: new Date().toISOString(),
      account: { email: user.email, createdAt: user.createdAt, emailVerifiedAt: user.emailVerifiedAt },
      notes: ['External logins and cookies are not included because JobPilot never stores them.', 'Form screenshots are omitted; they are deleted after 7 days.'],
      data,
    };
  }

  /** Permanently deletes the account and everything it owns. Returns the number of rows removed. */
  async delete(userId: string, tenantId: string): Promise<number> {
    await this.deps.cancelBilling(userId, tenantId);
    // Originals and their PDF copies (docs/features/cv-files.md).
    const files = (await this.database.query<{ storageKey: string; pdfStorageKey: string | null }>(
      'SELECT storage_key AS "storageKey", pdf_storage_key AS "pdfStorageKey" FROM cv_documents WHERE user_id=$1', [userId]))
      .flatMap((row) => [row.storageKey, row.pdfStorageKey]).filter((key): key is string => Boolean(key));
    const tables = await this.userTables();
    const removed = await this.database.transaction(async (tx) => {
      // References are checked at commit, so rows can go in any order (every foreign key is DEFERRABLE in PostgreSQL).
      await tx.execute(this.database.dialect === 'postgres' ? 'SET CONSTRAINTS ALL DEFERRED' : 'PRAGMA defer_foreign_keys = ON');
      let count = 0;
      for (const child of CHILD_TABLES) count += (await tx.execute(`DELETE FROM ${child.table} WHERE ${child.column} IN (${child.parent})`, [userId])).changes;
      count += (await tx.execute('DELETE FROM candidate_profile_versions WHERE created_by_user_id=$1', [userId])).changes;
      for (const { table } of tables) count += (await tx.execute(`DELETE FROM ${table} WHERE user_id=$1`, [userId])).changes;
      count += (await tx.execute("DELETE FROM rate_limit_buckets WHERE bucket_key LIKE '%' || $1 || '%'", [userId])).changes;
      count += (await tx.execute("DELETE FROM ai_call_usage WHERE scope IN ('user:' || $1, 'own:' || $1)", [userId])).changes;
      count += (await tx.execute('DELETE FROM users WHERE id=$1 AND tenant_id=$2', [userId, tenantId])).changes;
      const others = await tx.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM users WHERE tenant_id=$1', [tenantId]);
      if (!Number(others?.n ?? 0)) count += (await tx.execute('DELETE FROM tenants WHERE id=$1', [tenantId])).changes;
      return count;
    });
    for (const key of files) { try { this.deps.removeCv(key); } catch { /* metadata is gone; an orphan file is swept by the storage check */ } }
    return removed;
  }
}

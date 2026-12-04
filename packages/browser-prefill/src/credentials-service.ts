/**
 * Stored portal logins (autopilot `atsLogin`, off by default). Username and password are both encrypted
 * with JOBPILOT_DATA_ENCRYPTION_KEY and bound to the owner and host. The API only ever returns the host
 * and a masked username; the plaintext is only decrypted for the browser login step, and is never logged,
 * stored in a report, or sent to any model.
 */
import { randomUUID } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { SecretBox } from '../../security/src/secret-box.ts';

export class CredentialError extends Error {
  readonly code: 'VALIDATION' | 'NOT_FOUND' | 'NOT_CONFIGURED';
  constructor(message: string, code: CredentialError['code']) { super(message); this.code = code; this.name = 'CredentialError'; }
}
export interface CredentialSummary { id: string; host: string; username: string; updatedAt: string }

const HOST = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const mask = (value: string) => value.length <= 3 ? '***' : `${value.slice(0, 2)}***${value.slice(-1)}`;

export class AtsCredentialService {
  private readonly database: DatabasePort;
  private readonly box: SecretBox | null;
  constructor(database: DatabasePort, box: SecretBox | null) { this.database = database; this.box = box; }

  private requireBox(): SecretBox {
    if (!this.box) throw new CredentialError('Stored logins need JOBPILOT_DATA_ENCRYPTION_KEY on the server.', 'NOT_CONFIGURED');
    return this.box;
  }
  private aad(userId: string, tenantId: string, host: string, field: 'username' | 'password') { return `ats-credential:${userId}:${tenantId}:${host}:${field}`; }

  async save(userId: string, tenantId: string, body: Record<string, unknown>): Promise<CredentialSummary> {
    const box = this.requireBox();
    const host = typeof body.host === 'string' ? body.host.trim().toLowerCase() : '';
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!HOST.test(host)) throw new CredentialError('Enter the portal host name, for example company.myworkdayjobs.com.', 'VALIDATION');
    if (!username || username.length > 320 || !password || password.length > 512) throw new CredentialError('Enter a username and password.', 'VALIDATION');
    const now = new Date().toISOString();
    const usernameEncrypted = box.encrypt(username, this.aad(userId, tenantId, host, 'username'));
    const passwordEncrypted = box.encrypt(password, this.aad(userId, tenantId, host, 'password'));
    const id = await this.database.transaction(async (tx) => {
      const existing = await tx.queryOne<{ id: string }>('SELECT id FROM ats_credentials WHERE user_id=$1 AND tenant_id=$2 AND host=$3', [userId, tenantId, host]);
      if (existing) {
        await tx.execute('UPDATE ats_credentials SET username_encrypted=$1,password_encrypted=$2,updated_at=$3 WHERE id=$4', [usernameEncrypted, passwordEncrypted, now, existing.id]);
        return existing.id;
      }
      const newId = randomUUID();
      await tx.execute(`INSERT INTO ats_credentials(id,user_id,tenant_id,host,username_encrypted,password_encrypted,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$7)`,
        [newId, userId, tenantId, host, usernameEncrypted, passwordEncrypted, now]);
      return newId;
    });
    return { id, host, username: mask(username), updatedAt: now };
  }

  async list(userId: string, tenantId: string): Promise<CredentialSummary[]> {
    const rows = await this.database.query<{ id: string; host: string; usernameEncrypted: string; updatedAt: string }>(
      'SELECT id,host,username_encrypted AS "usernameEncrypted",updated_at AS "updatedAt" FROM ats_credentials WHERE user_id=$1 AND tenant_id=$2 ORDER BY host', [userId, tenantId]);
    return rows.map((row) => {
      let username = '(unreadable: encryption key changed)';
      try { if (this.box) username = mask(this.box.decrypt(row.usernameEncrypted, this.aad(userId, tenantId, row.host, 'username'))); } catch { /* keep placeholder */ }
      return { id: row.id, host: row.host, username, updatedAt: row.updatedAt };
    });
  }

  /** Plaintext login for one host, for the browser login step only. */
  async forHost(userId: string, tenantId: string, host: string): Promise<{ username: string; password: string } | null> {
    if (!this.box) return null;
    const row = await this.database.queryOne<{ u: string; p: string }>('SELECT username_encrypted AS u,password_encrypted AS p FROM ats_credentials WHERE user_id=$1 AND tenant_id=$2 AND host=$3',
      [userId, tenantId, host.toLowerCase()]);
    if (!row) return null;
    try {
      return { username: this.box.decrypt(row.u, this.aad(userId, tenantId, host.toLowerCase(), 'username')), password: this.box.decrypt(row.p, this.aad(userId, tenantId, host.toLowerCase(), 'password')) };
    } catch { return null; }
  }

  async delete(userId: string, tenantId: string, id: string): Promise<void> {
    const result = await this.database.execute('DELETE FROM ats_credentials WHERE id=$1 AND user_id=$2 AND tenant_id=$3', [id, userId, tenantId]);
    if (!result.changes) throw new CredentialError('Login not found.', 'NOT_FOUND');
  }
}

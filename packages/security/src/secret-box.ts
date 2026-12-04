/**
 * Encryption at rest for sensitive answers and stored portal logins: AES-256-GCM with a random 96-bit IV.
 *
 * The key comes from JOBPILOT_DATA_ENCRYPTION_KEY (32 bytes, base64). Generate one with:
 *   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
 * Keep it outside the database and its backups (a secret manager or the host's env). Losing it makes the
 * encrypted values unreadable; that is the point. Rotation: decrypt with the old key, re-encrypt with the
 * new one, then remove the old key (the "v1" prefix leaves room for a key id).
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const PREFIX = 'enc:v1:';

export class SecretBox {
  readonly #key: Buffer;
  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error('The data encryption key must be exactly 32 bytes.');
    this.#key = key;
  }

  /** The configured box, or null when no valid key is set (features that need it then stay off). */
  static fromEnv(env: Record<string, string | undefined> = process.env): SecretBox | null {
    const raw = env.JOBPILOT_DATA_ENCRYPTION_KEY;
    if (!raw) return null;
    const key = Buffer.from(raw, 'base64');
    return key.length === 32 ? new SecretBox(key) : null;
  }

  /** `aad` binds a value to its owner and purpose, so a ciphertext copied to another row will not decrypt. */
  encrypt(plaintext: string, aad: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }

  decrypt(value: string, aad: string): string {
    if (!SecretBox.isEncrypted(value)) throw new Error('Value is not encrypted.');
    const raw = Buffer.from(value.slice(PREFIX.length), 'base64');
    if (raw.length < 29) throw new Error('Encrypted value is truncated.');
    const decipher = createDecipheriv('aes-256-gcm', this.#key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  }

  static isEncrypted(value: string): boolean { return value.startsWith(PREFIX); }
}

/**
 * Encryption at rest for sensitive application answers (EEO, salary, visa, work authorization…):
 * AES-256-GCM, random 96-bit IV, authenticated with an AAD that binds each value to its owner and purpose.
 *
 * JobPilot does not store external logins or session cookies at all; this box is for profile answers only.
 *
 * Keys (32 bytes, base64):
 *   JOBPILOT_DATA_ENCRYPTION_KEY           current key: encrypts new values, decrypts its own
 *   JOBPILOT_DATA_ENCRYPTION_KEY_PREVIOUS  optional, only during a rotation: decrypts old values
 * Each ciphertext records the id of the key that made it (`enc:v1:<kid>:<data>`), so both keys can be
 * live at once. Backup, rotation and loss procedures: docs/operations/encryption-keys.md.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const PREFIX = 'enc:v1:';

export function keyId(key: Buffer): string { return createHash('sha256').update(key).digest('hex').slice(0, 8); }

function parseKey(raw: string | undefined): Buffer | null {
  if (!raw) return null;
  const key = Buffer.from(raw, 'base64');
  return key.length === 32 ? key : null;
}

export class SecretBox {
  readonly #current: Buffer;
  readonly #keys: Map<string, Buffer>;
  readonly currentKeyId: string;

  constructor(current: Buffer, previous: Buffer[] = []) {
    for (const key of [current, ...previous]) if (key.length !== 32) throw new Error('Data encryption keys must be exactly 32 bytes.');
    this.#current = current;
    this.currentKeyId = keyId(current);
    this.#keys = new Map([...previous, current].map((key) => [keyId(key), key]));
  }

  /** The configured box, or null when no valid current key is set (features that need it then stay off). */
  static fromEnv(env: Record<string, string | undefined> = process.env): SecretBox | null {
    const current = parseKey(env.JOBPILOT_DATA_ENCRYPTION_KEY);
    if (!current) return null;
    const previous = parseKey(env.JOBPILOT_DATA_ENCRYPTION_KEY_PREVIOUS);
    return new SecretBox(current, previous ? [previous] : []);
  }

  encrypt(plaintext: string, aad: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#current, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return `${PREFIX}${this.currentKeyId}:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')}`;
  }

  decrypt(value: string, aad: string): string {
    const { kid, data } = SecretBox.parse(value);
    const key = this.#keys.get(kid);
    if (!key) throw new Error(`No key loaded for key id ${kid}.`);
    if (data.length < 29) throw new Error('Encrypted value is truncated.');
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
  }

  /** True when the value was made with a key other than the current one (it needs re-encrypting). */
  needsRotation(value: string): boolean { return SecretBox.parse(value).kid !== this.currentKeyId; }

  static isEncrypted(value: string): boolean { return value.startsWith(PREFIX); }
  static parse(value: string): { kid: string; data: Buffer } {
    const match = value.match(/^enc:v1:([0-9a-f]{8}):([A-Za-z0-9+/=]+)$/);
    if (!match) throw new Error('Value is not in the enc:v1 format.');
    return { kid: match[1], data: Buffer.from(match[2], 'base64') };
  }
}

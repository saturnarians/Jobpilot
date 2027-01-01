/**
 * Password hashing off the event loop (docs/features/accounts.md#password-checks-under-load).
 *
 * scrypt takes about 45 ms of CPU. Run with scryptSync it held the API's only thread, so a sign-in surge froze every
 * other request (measured: /health waited 17 s behind 2,000 logins). crypto.scrypt runs on libuv's thread pool
 * instead, so other requests keep being answered. At most `concurrency` checks run at once, so the pool keeps threads
 * free for file and DNS work, and at most `maxWaiting` wait; beyond that a check fails fast with PasswordBusyError
 * (HTTP 503 + Retry-After) rather than queueing for minutes. The stored format is unchanged: `salt:hex`, scrypt
 * N=16384, r=8, p=1, 64 bytes, so existing passwords keep working.
 */
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { availableParallelism } from 'node:os';

const KEY_LENGTH = 64;

export class PasswordBusyError extends Error {
  constructor() { super('Too many password checks at once.'); this.name = 'PasswordBusyError'; }
}

export interface PasswordHasherOptions { concurrency?: number; maxWaiting?: number; derive?: (password: string, salt: string) => Promise<Buffer> }

const deriveScrypt = (password: string, salt: string) => new Promise<Buffer>((done, fail) => {
  scrypt(password, salt, KEY_LENGTH, (error, key) => { if (error) fail(error); else done(key); });
});

export class PasswordHasher {
  readonly concurrency: number;
  readonly maxWaiting: number;
  readonly #derive: (password: string, salt: string) => Promise<Buffer>;
  #running = 0;
  readonly #waiting: Array<() => void> = [];

  constructor(options: PasswordHasherOptions = {}) {
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? 2));
    this.maxWaiting = Math.max(0, Math.floor(options.maxWaiting ?? this.concurrency * 200));
    this.#derive = options.derive ?? deriveScrypt;
  }

  /** True when a new check would be refused: callers answer "busy" before doing any other work for it. */
  get full(): boolean { return this.#running >= this.concurrency && this.#waiting.length >= this.maxWaiting; }

  /** Checks running and waiting now (for metrics and tests). */
  get load(): { running: number; waiting: number } { return { running: this.#running, waiting: this.#waiting.length }; }

  async hash(password: string): Promise<string> {
    const salt = randomBytes(16).toString('hex');
    return `${salt}:${(await this.#slot(() => this.#derive(password, salt))).toString('hex')}`;
  }

  /** False for a malformed stored value; still does the full work, so timing does not tell them apart. */
  async verify(password: string, stored: string): Promise<boolean> {
    const [salt, expectedHex] = stored.split(':');
    const actual = await this.#slot(() => this.#derive(password, salt || '0'.repeat(32)));
    if (!salt || !expectedHex) return false;
    const expected = Buffer.from(expectedHex, 'hex');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  async #slot<T>(run: () => Promise<T>): Promise<T> {
    if (this.#running >= this.concurrency) {
      if (this.#waiting.length >= this.maxWaiting) throw new PasswordBusyError();
      await new Promise<void>((resume) => this.#waiting.push(resume));
    } else this.#running++;
    try { return await run(); }
    finally {
      // Hand the slot straight to the next waiter, so running never drops and rises again in between.
      const next = this.#waiting.shift();
      if (next) next(); else this.#running--;
    }
  }
}

/**
 * From the environment: JOBPILOT_PASSWORD_CHECKS_AT_ONCE (default: CPU cores, 1–4, leaving pool threads for other
 * work) and JOBPILOT_PASSWORD_CHECKS_WAITING (default 200 per check at once, about 9 s of waiting on 2 cores).
 */
export function passwordHasherFromEnv(env: Record<string, string | undefined> = process.env): PasswordHasher {
  const atOnce = readInteger(env.JOBPILOT_PASSWORD_CHECKS_AT_ONCE, Math.min(4, Math.max(1, availableParallelism())), 1, 64, 'JOBPILOT_PASSWORD_CHECKS_AT_ONCE');
  const waiting = readInteger(env.JOBPILOT_PASSWORD_CHECKS_WAITING, atOnce * 200, 0, 100_000, 'JOBPILOT_PASSWORD_CHECKS_WAITING');
  return new PasswordHasher({ concurrency: atOnce, maxWaiting: waiting });
}

function readInteger(value: string | undefined, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined || value.trim() === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  return number;
}

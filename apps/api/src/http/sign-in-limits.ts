/** Sign-in limits, kept apart from the routes so tests and tools can read them without starting the app. */
import { createHash } from 'node:crypto';

/**
 * Sign-in limits (docs/features/accounts.md#sign-in-limits). Mobile networks in Nigeria put thousands of customers
 * behind one address (CGNAT), so a per-address limit alone refused real people: 490 of 500 in a load test. Each
 * form now has a generous per-address limit, which still stops one machine hammering, and a tight per-email limit,
 * which protects each account from password guessing whatever addresses the guesses come from.
 */
export const SIGN_IN_LIMITS = {
  register: { perAddress: 60, perEmail: 3, windowMs: 60 * 60_000 },
  // 1,000 per address: a load test put 500 people behind one address in seconds; each account still gets 10 tries.
  login: { perAddress: 1000, perEmail: 10, windowMs: 15 * 60_000 },
  verifyResend: { perAddress: 30, perEmail: 3, windowMs: 15 * 60_000 },
  passwordReset: { perAddress: 50, perEmail: 3, windowMs: 15 * 60_000 },
} as const;

/** A per-email limit key: a hash, so the rate-limit table never holds addresses. Anything unusable shares one key. */
export function emailLimitKey(kind: string, email: unknown): string {
  const normal = typeof email === 'string' ? email.trim().toLowerCase().slice(0, 254) : '';
  return `${kind}-email:${createHash('sha256').update(normal).digest('hex').slice(0, 32)}`;
}

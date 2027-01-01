/** Sign-in limits, kept apart from the routes so tests and tools can read them without starting the app. */
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

/**
 * Sign-in limits (docs/features/accounts.md#sign-in-limits). Mobile networks in Nigeria put thousands of customers
 * behind one address (CGNAT), so a per-address limit alone refused real people: 490 of 500 in a load test. Each
 * form now has a generous per-address limit, which still stops one machine hammering, and a per-email limit.
 * Signing in is tight per email *and* network instead, so a stranger's wrong guesses do not lock the owner out; the
 * looser per-email limit still caps guessing spread over many networks.
 */
export const SIGN_IN_LIMITS = {
  register: { perAddress: 60, perEmail: 3, windowMs: 60 * 60_000 },
  // 1,000 per address: a load test put 500 people behind one address in seconds; each account still gets 10 tries.
  // shortcut: 10 networks together can still use up perEmail and lock an account for the window; if that happens, let known devices past it.
  login: { perAddress: 1000, perEmailAndNetwork: 10, perEmail: 100, windowMs: 15 * 60_000 },
  verifyResend: { perAddress: 30, perEmail: 3, windowMs: 15 * 60_000 },
  passwordReset: { perAddress: 50, perEmail: 3, windowMs: 15 * 60_000 },
} as const;

/** A per-email limit key: a hash, so the rate-limit table never holds addresses. Anything unusable shares one key. */
export function emailLimitKey(kind: string, email: unknown): string {
  const normal = typeof email === 'string' ? email.trim().toLowerCase().slice(0, 254) : '';
  return `${kind}-email:${createHash('sha256').update(normal).digest('hex').slice(0, 32)}`;
}

/** The network an address belongs to: itself for IPv4, the /64 for IPv6, where one connection owns the whole /64. */
export function networkOf(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const left = head.split(':').filter(Boolean), right = (tail ?? '').split(':').filter(Boolean);
  const groups = tail === undefined ? left : [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}

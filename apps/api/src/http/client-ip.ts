/**
 * The address rate limits are keyed on. Behind a reverse proxy (Caddy in deploy/), every connection comes from
 * the proxy, so one abuser would exhaust the limit for everybody. With JOBPILOT_TRUST_PROXY=1 the client
 * address is read from X-Forwarded-For instead, but only when the connection itself comes from a private or
 * loopback address (the proxy on the same host or Docker network). A request that reaches the API directly
 * from the internet cannot pick its own rate-limit key by sending the header.
 */
import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';

export function clientIp(request: IncomingMessage, trustProxy = process.env.JOBPILOT_TRUST_PROXY === '1'): string {
  const peer = normalize(request.socket.remoteAddress ?? '');
  if (!trustProxy || !isPrivate(peer)) return peer || 'unknown';
  const header = request.headers['x-forwarded-for'];
  const hops = (Array.isArray(header) ? header.join(',') : header ?? '').split(',').map((part) => normalize(part.trim())).filter(Boolean);
  // The proxy appends the address it saw last; anything to the left came from the client and is not trusted.
  const last = hops.at(-1);
  return last && isIP(last) ? last : peer || 'unknown';
}

function normalize(address: string): string {
  return address.startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address;
}

function isPrivate(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number) as [number, number];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (isIP(address) === 6) {
    const lower = address.toLowerCase();
    return lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd');
  }
  return false;
}

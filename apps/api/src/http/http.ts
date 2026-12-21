/** HTTP primitives shared by every route: responses, cookies, body parsing, rate limiting, origin checks. */
import { replayConnectSource } from './replay.ts';
import { type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { ApplicationError } from '../../../../packages/applications/src/application-service.ts';
import { createHash, timingSafeEqual } from 'node:crypto';
import { store, isProduction } from '../composition.ts';

export const COOKIE_NAME = 'jobpilot_session';
export const MAX_JSON_BYTES = 32_000;
export const MAX_CV_BYTES = 5 * 1024 * 1024;

export function readBearerToken(value: string | string[] | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  // Extension tokens are 43 base64url characters; personal access tokens add the jp_pat_ prefix.
  const match = value.match(/^Bearer ((?:jp_pat_)?[A-Za-z0-9_-]{43})$/);
  return match?.[1];
}

export function cryptoRandomId(): string { return randomUUID(); }

export function boundedInteger(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

export async function rateLimit(response: ServerResponse, key: string, limit: number, windowMs: number): Promise<boolean> {
  if (await store.consumeRateLimit(key, limit, windowMs)) return true;
  response.setHeader('retry-after', String(Math.ceil(windowMs / 1000)));
  send(response, 429, { error: { code: 'RATE_LIMITED', message: 'Too many requests. Try again later.' } });
  return false;
}

/** Same counter as rateLimit(), for callers that degrade instead of answering 429. */
export async function rateLimitAllowed(key: string, limit: number, windowMs: number): Promise<boolean> {
  return store.consumeRateLimit(key, limit, windowMs);
}

export function isValidOrigin(originHeader: string | undefined, hostHeader: string | undefined): boolean {
  if (!originHeader) return !isProduction;
  try {
    const origin = new URL(originHeader).origin;
    const expected = process.env.APP_ORIGIN ? new URL(process.env.APP_ORIGIN).origin : `http://${hostHeader ?? 'localhost'}`;
    return origin === expected;
  } catch { return false; }
}

export function cleanText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new TypeError(`Invalid ${field}: expected 1-${max} characters.`);
  return value.trim();
}

export function sendHtml(response: ServerResponse, html: string, nonce: string): void {
  response.statusCode = 200;
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'no-referrer');
  response.setHeader('x-frame-options', 'DENY');
  response.setHeader('content-security-policy', `default-src 'none'; style-src 'self'; script-src 'nonce-${nonce}'; connect-src 'self'${replayConnectSource()}; img-src 'self'; manifest-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`);
  response.end(html);
}

export function setJsonHeaders(response: ServerResponse): void {
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('referrer-policy', 'no-referrer');
}

export function safeTokenEqual(expected: string, actual: string): boolean {
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(actual).digest();
  return timingSafeEqual(a, b);
}

export function send(response: ServerResponse, status: number, body: unknown): void { response.statusCode = status; response.end(JSON.stringify(body)); }

/** Marks a sign-in without "Remember me", so renewals keep its session cookie one that ends when the browser closes. */
const SESSION_ONLY = 'jobpilot_session_only';

export function setSessionCookie(response: ServerResponse, token: string, expiresAt: string, remember = true): void {
  const maxAge = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
  const secure = isProduction ? '; Secure' : '';
  appendSetCookie(response, `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/${remember ? `; Max-Age=${maxAge}` : ''}${secure}`);
  appendSetCookie(response, remember ? `${SESSION_ONLY}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}` : `${SESSION_ONLY}=1; HttpOnly; SameSite=Strict; Path=/${secure}`);
}

/** False when the session was signed in without "Remember me". */
export function rememberedSession(request: IncomingMessage): boolean { return readCookie(request.headers.cookie, SESSION_ONLY) !== '1'; }

export function clearSessionCookie(response: ServerResponse): void {
  const attributes = `HttpOnly; SameSite=Strict; Path=/; Max-Age=0${isProduction ? '; Secure' : ''}`;
  appendSetCookie(response, `${COOKIE_NAME}=; ${attributes}`);
  appendSetCookie(response, `${SESSION_ONLY}=; ${attributes}`);
}

export function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  for (const part of (cookieHeader ?? '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return decodeURIComponent(part.slice(separator + 1).trim());
  }
  return undefined;
}

export async function readJson(request: IncomingMessage, maxBytes = MAX_JSON_BYTES): Promise<Record<string, unknown>> {
  const raw = await readRaw(request, maxBytes);
  const parsed: unknown = JSON.parse(raw.toString('utf8') || '{}');
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new ApplicationError('Request body must be a JSON object.', 'VALIDATION');
  return parsed as Record<string, unknown>;
}

export async function readRaw(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error('BODY_TOO_LARGE');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}

/**
 * Sign-in lands on the dashboard. The exceptions are links carrying a task to finish (a job link, or connecting the
 * extension). An allow-list of same-site paths, so never an open redirect.
 */
export function safeReturnTo(value: string | null | undefined): string {
  return value && /^\/(launch|prepare|extension\/authorize)\?/.test(value) && !value.includes('\\') ? value : '/dashboard';
}

/** Adds a Set-Cookie header without dropping cookies already set on this response. */
export function appendSetCookie(response: ServerResponse, cookie: string): void {
  const current = response.getHeader('set-cookie');
  const list = current === undefined ? [] : Array.isArray(current) ? current : [String(current)];
  response.setHeader('set-cookie', [...list, cookie]);
}

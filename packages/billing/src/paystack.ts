/**
 * Minimal Paystack client and webhook verification. No SDK: two REST calls and HMAC checks.
 *
 * Webhooks (https://paystack.com/docs/v2/developer-tools/integration/webhooks):
 * - `Paystack-Signature: t=<unix>,v1=whk_<id>:<hex>[,v1=...]`: HMAC-SHA512 over `${t}.${rawBody}` keyed with the
 *   full signing secret (`whsec_...`); reject when `t` is more than 300 s from now.
 * - Legacy `X-Paystack-Signature`: HMAC-SHA512 of the raw body keyed with the secret key. Deprecated but still
 *   sent; accepted only when no signing secret is configured, or when the new header is absent.
 * Card data never reaches JobPilot: checkout happens on Paystack's hosted page.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const HEX_128 = /^[0-9a-f]{128}$/;
const equalHex = (a: string, b: string) => HEX_128.test(a) && HEX_128.test(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

export interface WebhookKeys { secretKey?: string; signingSecret?: string }

export function verifyPaystackWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>, keys: WebhookKeys, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  const header = (name: string) => { const value = headers[name]; return Array.isArray(value) ? value[0] : value; };
  const modern = header('paystack-signature');
  if (modern && keys.signingSecret) {
    const parts = modern.split(',').map((part) => part.trim());
    const t = Number(parts.find((part) => part.startsWith('t='))?.slice(2));
    if (!Number.isInteger(t) || Math.abs(nowSeconds - t) > 300) return false;
    const expected = createHmac('sha512', keys.signingSecret).update(`${t}.`).update(rawBody).digest('hex');
    return parts.filter((part) => part.startsWith('v1=')).some((part) => equalHex(expected, part.slice(3).split(':')[1] ?? ''));
  }
  const legacy = header('x-paystack-signature');
  if (legacy && keys.secretKey) return equalHex(createHmac('sha512', keys.secretKey).update(rawBody).digest('hex'), legacy.toLowerCase());
  return false;
}

export interface PaystackClient {
  initializeTransaction(input: { email: string; amountKobo: number; planCode: string; callbackUrl: string; metadata: Record<string, string> }): Promise<{ authorizationUrl: string; reference: string }>;
  disableSubscription(input: { code: string; emailToken: string }): Promise<void>;
}

export class PaystackApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.name = 'PaystackApiError'; this.status = status; }
}

export function createPaystackClient(secretKey: string, fetchImpl: typeof fetch = fetch, baseUrl = 'https://api.paystack.co'): PaystackClient {
  async function call<T>(path: string, body: unknown): Promise<T> {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${secretKey}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const parsed = await response.json().catch(() => ({})) as { status?: boolean; message?: string; data?: T };
    if (!response.ok || parsed.status !== true || !parsed.data) throw new PaystackApiError(parsed.message ?? `Paystack returned HTTP ${response.status}.`, response.status);
    return parsed.data;
  }
  return {
    async initializeTransaction(input) {
      const data = await call<{ authorization_url: string; reference: string }>('/transaction/initialize', {
        email: input.email, amount: input.amountKobo, plan: input.planCode, callback_url: input.callbackUrl, metadata: input.metadata,
      });
      const url = new URL(data.authorization_url);
      if (url.protocol !== 'https:' || !/(^|\.)paystack\.(com|co)$/.test(url.hostname)) throw new PaystackApiError('Unexpected checkout address from Paystack.', 502);
      return { authorizationUrl: url.toString(), reference: data.reference };
    },
    async disableSubscription(input) { await call('/subscription/disable', { code: input.code, token: input.emailToken }); },
  };
}

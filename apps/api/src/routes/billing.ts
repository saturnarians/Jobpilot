/** Routes: billing. Each function returns NEXT when the request is not one of its routes. */
import { BillingError } from '../../../../packages/billing/src/billing-service.ts';
import { verifyPaystackWebhook } from '../../../../packages/billing/src/paystack.ts';
import { auth, billing } from '../composition.ts';
import { rateLimit, send, readRaw } from '../http/http.ts';
import { NEXT, type AuthedContext, type PublicContext } from './context.ts';

export async function billingWebhookRoute(ctx: PublicContext): Promise<unknown> {
  const { request, response, url, method } = ctx;
  // Paystack webhook: no session; authenticity comes from the signature over the raw body.
  if (method === 'POST' && url.pathname === '/api/v1/billing/paystack/webhook') {
  if (!billing.enabled) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Not found.' } });
  const raw = await readRaw(request, 256_000);
  if (!verifyPaystackWebhook(raw, request.headers, { secretKey: process.env.PAYSTACK_SECRET_KEY, signingSecret: process.env.PAYSTACK_WEBHOOK_SIGNING_SECRET })) {
    return send(response, 401, { error: { code: 'INVALID_SIGNATURE', message: 'Invalid webhook signature.' } });
  }
  try { await billing.handleWebhook(raw); } catch { return send(response, 500, { error: { code: 'WEBHOOK_FAILED', message: 'Could not process the event.' } }); }
  return send(response, 200, { received: true });
  }

  return NEXT;
}

export async function billingRoutes(ctx: AuthedContext): Promise<unknown> {
  const { response, url, method, userId, tenantId } = ctx;
  // Billing: plan, usage and limits; checkout and cancellation go through Paystack.
  if (url.pathname.startsWith('/api/v1/billing')) {
    if (!tenantId) return send(response, 403, { error: { code: 'AUTH_REQUIRED', message: 'Sign in to continue.' } });
    try {
      if (method === 'GET' && url.pathname === '/api/v1/billing') return send(response, 200, { data: await billing.summary(userId, tenantId) });
      if (method === 'POST' && url.pathname === '/api/v1/billing/checkout') {
        if (!await rateLimit(response, `billing-checkout:${tenantId}:${userId}`, 10, 60 * 60_000)) return;
        const email = await auth.emailFor(userId, tenantId);
        if (!email) return send(response, 404, { error: { code: 'NOT_FOUND', message: 'Account not found.' } });
        return send(response, 200, { data: await billing.startCheckout(userId, tenantId, email) });
      }
      if (method === 'POST' && url.pathname === '/api/v1/billing/cancel') { await billing.cancel(userId, tenantId); return send(response, 200, { data: await billing.summary(userId, tenantId) }); }
    } catch (error) {
      if (error instanceof BillingError) return send(response, error.code === 'NOT_CONFIGURED' ? 503 : error.code === 'PROVIDER_ERROR' ? 502 : 409, { error: { code: error.code, message: error.message } });
      throw error;
    }
  }

  return NEXT;
}

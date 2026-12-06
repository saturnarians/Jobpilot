/** Delivers email-verification and password-reset tokens through the configured email provider. */
import { type IssuedAccountToken } from '../../../../packages/identity/src/auth-service.ts';
import { createHash } from 'node:crypto';
import { auth, isProduction } from '../composition.ts';

export async function deliverAccountToken(purpose: 'EMAIL_VERIFY' | 'PASSWORD_RESET', issued: IssuedAccountToken): Promise<void> {
  const endpoint = process.env.EMAIL_DELIVERY_URL;
  const token = process.env.EMAIL_DELIVERY_TOKEN;
  if (!endpoint || !token) {
    if (isProduction) throw new Error('Email delivery is not configured.');
    return; // local development exposes one-time tokens in the response only
  }
  // The link puts the token in the #fragment, which browsers never send to servers (logs, proxies, Referer).
  const origin = process.env.APP_ORIGIN?.replace(/\/+$/, '');
  const link = purpose === 'EMAIL_VERIFY' && origin ? `${origin}/verify-email#token=${encodeURIComponent(issued.token)}` : undefined;
  const payload = JSON.stringify({ to: issued.email, template: purpose === 'EMAIL_VERIFY' ? 'jobpilot-email-verification' : 'jobpilot-password-reset',
    token: issued.token, expiresAt: issued.expiresAt, ...(link ? { link } : {}) });
  // The stable idempotency key lets compatible delivery gateways suppress duplicate sends on retry.
  const idempotencyKey = createHash('sha256').update(`${purpose}:${issued.token}`).digest('hex');
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
        body: payload,
        signal: AbortSignal.timeout(5_000),
      });
      if (response.ok) return;
      if (response.status < 500 || attempt === 1) throw new Error(`Email delivery provider returned HTTP ${response.status}.`);
      lastError = new Error(`Email delivery provider returned HTTP ${response.status}.`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Email delivery provider returned HTTP ') && !/HTTP 5\d\d\./.test(error.message)) throw error;
      lastError = error;
      if (attempt === 1) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  // Never include provider response bodies, auth headers, or the one-time token in errors/logs.
  throw new Error(`Email delivery failed after bounded retries (${lastError instanceof Error ? lastError.name : 'unknown error'}).`);
}

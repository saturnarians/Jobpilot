/** Delivers account emails (verification, password reset, "you already have an account") through the configured provider. */
import { type IssuedAccountToken } from '../../../../packages/identity/src/auth-service.ts';
import { createHash } from 'node:crypto';
import { isProduction, store } from '../composition.ts';

export async function deliverAccountToken(purpose: 'EMAIL_VERIFY' | 'PASSWORD_RESET', issued: IssuedAccountToken): Promise<void> {
  // The link puts the token in the #fragment, which browsers never send to servers (logs, proxies, Referer).
  const origin = appOrigin();
  const link = purpose === 'EMAIL_VERIFY' && origin ? `${origin}/verify-email#token=${encodeURIComponent(issued.token)}` : undefined;
  await postEmail({ to: issued.email, template: purpose === 'EMAIL_VERIFY' ? 'jobpilot-email-verification' : 'jobpilot-password-reset',
    token: issued.token, expiresAt: issued.expiresAt, ...(link ? { link } : {}) },
  // The stable idempotency key lets compatible delivery gateways suppress duplicate sends on retry.
  createHash('sha256').update(`${purpose}:${issued.token}`).digest('hex'));
}

/**
 * Tells a verified account's owner that someone tried to sign up with their email. The sign-up page shows
 * "check your email" either way, so only the inbox owner learns the account exists. At most one notice per
 * address per hour, so the form cannot be used to flood someone's inbox.
 */
export async function deliverAccountExistsNotice(email: string): Promise<void> {
  if (!await store.consumeRateLimit(`account-exists-notice:${email}`, 1, 60 * 60_000)) return;
  const origin = appOrigin();
  const hour = Math.floor(Date.now() / 3_600_000);
  await postEmail({ to: email, template: 'jobpilot-account-exists', ...(origin ? { link: `${origin}/login` } : {}) },
    createHash('sha256').update(`ACCOUNT_EXISTS:${email}:${hour}`).digest('hex'));
}

/**
 * Runs an email send after the response, for endpoints whose answer must not depend on whether an account
 * exists. Awaiting the send would make "account exists" responses measurably slower than "no account".
 * The cost: a failed send is logged rather than shown; the person can use "resend" or "forgot password".
 */
export function sendInBackground(label: string, requestId: string, send: () => Promise<void>): void {
  void send().catch((error: unknown) => {
    // Never log the token, the address or provider bodies; postEmail's errors already omit them.
    console.error('Account email failed', { label, requestId, error: error instanceof Error ? error.message : 'unknown error' });
  });
}

function appOrigin(): string | undefined {
  return process.env.APP_ORIGIN?.replace(/\/+$/, '') || undefined;
}

async function postEmail(body: Record<string, string>, idempotencyKey: string): Promise<void> {
  const endpoint = process.env.EMAIL_DELIVERY_URL;
  const token = process.env.EMAIL_DELIVERY_TOKEN;
  if (!endpoint || !token) {
    if (isProduction) throw new Error('Email delivery is not configured.');
    return; // local development exposes one-time tokens in the response only
  }
  const payload = JSON.stringify(body);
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

/** Delivers account emails (verification, password reset, "you already have an account") through the configured sender. */
import { type IssuedAccountToken } from '../../../../packages/identity/src/auth-service.ts';
import type { AccountEmail } from '../../../../packages/email/src/templates.ts';
import { createHash } from 'node:crypto';
import { emailSender, isProduction, store } from '../composition.ts';
import { logger } from '../http/log.ts';

export async function deliverAccountToken(purpose: 'EMAIL_VERIFY' | 'PASSWORD_RESET', issued: IssuedAccountToken): Promise<void> {
  // Links put the token in the #fragment, which browsers never send to servers (logs, proxies, Referer).
  const origin = appOrigin();
  const page = purpose === 'EMAIL_VERIFY' ? 'verify-email' : 'reset-password';
  const link = origin ? `${origin}/${page}#token=${encodeURIComponent(issued.token)}` : undefined;
  await deliver({ to: issued.email, template: purpose === 'EMAIL_VERIFY' ? 'jobpilot-email-verification' : 'jobpilot-password-reset',
    token: issued.token, expiresAt: issued.expiresAt, ...(link ? { link } : {}) },
  // The stable idempotency key lets compatible delivery services suppress duplicate sends on retry.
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
  await deliver({ to: email, template: 'jobpilot-account-exists', ...(origin ? { link: `${origin}/login` } : {}) },
    createHash('sha256').update(`ACCOUNT_EXISTS:${email}:${hour}`).digest('hex'));
}

/**
 * Runs an email send after the response, for endpoints whose answer must not depend on whether an account
 * exists. Awaiting the send would make "account exists" responses measurably slower than "no account".
 * The cost: a failed send is logged rather than shown; the person can use "resend" or "forgot password".
 */
export function sendInBackground(label: string, requestId: string, send: () => Promise<void>): void {
  void send().catch((error: unknown) => {
    // Only the error type: a mail provider's message can carry the recipient address or its reply (docs/operations/monitoring.md).
    logger.error({ label, requestId, errorClass: error instanceof Error ? error.name : 'UnknownError' }, 'Account email failed');
  });
}

function appOrigin(): string | undefined {
  return process.env.APP_ORIGIN?.replace(/\/+$/, '') || undefined;
}

async function deliver(email: AccountEmail, idempotencyKey: string): Promise<void> {
  if (!emailSender) {
    if (isProduction) throw new Error('Email delivery is not configured.');
    return; // Local development exposes one-time tokens in the response only.
  }
  await emailSender.send(email, idempotencyKey);
}

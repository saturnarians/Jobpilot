/**
 * Email delivery port and its two adapters (docs/operations/email.md):
 *  - SMTP (nodemailer): any SMTP account, e.g. a Gmail address with an app password, or Brevo's free SMTP relay.
 *    JobPilot renders the message itself. This needs no domain of your own.
 *  - Webhook: posts the template name and fields to EMAIL_DELIVERY_URL and lets that service render and send.
 */
import { createTransport, type Transporter } from 'nodemailer';
import { renderAccountEmail, type AccountEmail } from './templates.ts';

export interface EmailSender {
  readonly kind: 'smtp' | 'webhook';
  /** `idempotencyKey` is stable across retries of the same message. */
  send(email: AccountEmail, idempotencyKey: string): Promise<void>;
}

export interface SmtpOptions {
  host: string; port: number; user: string; password: string;
  /** "Name <address>". With Gmail it must be the Gmail address itself, or Gmail rewrites it. */
  from: string;
  /** Production requires an encrypted connection (465 implicit TLS, or STARTTLS on 587). */
  requireTls: boolean;
}

export class SmtpEmailSender implements EmailSender {
  readonly kind = 'smtp' as const;
  private readonly transporter: Transporter;
  private readonly from: string;

  constructor(options: SmtpOptions) {
    this.from = options.from;
    this.transporter = createTransport({
      host: options.host,
      port: options.port,
      secure: options.port === 465,
      requireTLS: options.requireTls && options.port !== 465,
      ...(options.requireTls ? {} : { ignoreTLS: true }),
      auth: options.user ? { user: options.user, pass: options.password } : undefined,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
  }

  /** Connects and authenticates without sending anything (used by `pnpm doctor --network`). */
  async verify(): Promise<void> {
    try {
      await this.transporter.verify();
    } catch (error) {
      const code = typeof (error as { responseCode?: unknown }).responseCode === 'number' ? ` (SMTP ${(error as { responseCode: number }).responseCode})` : '';
      throw new Error(`SMTP login failed${code}.`);
    }
  }

  async send(email: AccountEmail, idempotencyKey: string): Promise<void> {
    const rendered = renderAccountEmail(email);
    try {
      await this.transporter.sendMail({
        from: this.from, to: rendered.to, subject: rendered.subject, text: rendered.text, html: rendered.html,
        // A Message-ID derived from the idempotency key lets receiving servers collapse a retried duplicate.
        messageId: `<${idempotencyKey.slice(0, 40)}@jobpilot.local>`,
      });
    } catch (error) {
      // SMTP errors can echo addresses and server banners; keep only the class and response code.
      const code = typeof (error as { responseCode?: unknown }).responseCode === 'number' ? ` (SMTP ${(error as { responseCode: number }).responseCode})` : '';
      throw new Error(`SMTP delivery failed${code}.`);
    }
  }
}

export class WebhookEmailSender implements EmailSender {
  readonly kind = 'webhook' as const;
  private readonly endpoint: string;
  private readonly token: string;

  constructor(endpoint: string, token: string) {
    this.endpoint = endpoint;
    this.token = token;
  }

  async send(email: AccountEmail, idempotencyKey: string): Promise<void> {
    const payload = JSON.stringify(email);
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetch(this.endpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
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
}

/**
 * Picks the adapter from the environment. SMTP wins when SMTP_HOST is set. Returns null when neither is
 * configured; production refuses to start in that case (composition.ts).
 */
export function emailSenderFromEnv(env: Record<string, string | undefined>, production: boolean): EmailSender | null {
  if (env.SMTP_HOST) {
    const port = Number(env.SMTP_PORT ?? 587);
    if (!Number.isInteger(port) || port <= 0) throw new Error('SMTP_PORT must be a port number.');
    if (!env.EMAIL_FROM) throw new Error('Set EMAIL_FROM (e.g. "JobPilot <you@gmail.com>") when SMTP_HOST is set.');
    if (production && (!env.SMTP_USER || !env.SMTP_PASSWORD)) throw new Error('Set SMTP_USER and SMTP_PASSWORD in production.');
    if (production && env.SMTP_REQUIRE_TLS === 'false') throw new Error('SMTP_REQUIRE_TLS=false is not allowed in production.');
    return new SmtpEmailSender({ host: env.SMTP_HOST, port, user: env.SMTP_USER ?? '', password: env.SMTP_PASSWORD ?? '', from: env.EMAIL_FROM,
      requireTls: env.SMTP_REQUIRE_TLS !== 'false' });
  }
  if (env.EMAIL_DELIVERY_URL && env.EMAIL_DELIVERY_TOKEN) return new WebhookEmailSender(env.EMAIL_DELIVERY_URL, env.EMAIL_DELIVERY_TOKEN);
  return null;
}

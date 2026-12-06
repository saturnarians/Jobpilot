/**
 * Plans, usage limits and Paystack subscription state (docs/features/billing.md).
 *
 * Billing is off unless PAYSTACK_SECRET_KEY and PAYSTACK_PRO_PLAN_CODE are set; then every account is
 * SELF_HOSTED with no limits. When on, accounts are FREE until a Paystack subscription makes them PRO.
 * Plan state changes only through verified webhooks, never through the checkout redirect.
 */
import { createHash } from 'node:crypto';
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { createPaystackClient, type PaystackClient } from './paystack.ts';

export type Plan = 'SELF_HOSTED' | 'FREE' | 'PRO';
export type BillingStatus = 'INACTIVE' | 'ACTIVE' | 'NON_RENEWING' | 'PAST_DUE' | 'CANCELLED';
export interface Entitlements { rehearsalsPerMonth: number; draftsPerMonth: number }

/** Monthly limits. A rehearsal opens a browser; a draft may call a paid model. */
export const PLAN_LIMITS: Record<Plan, Entitlements> = {
  SELF_HOSTED: { rehearsalsPerMonth: Number.POSITIVE_INFINITY, draftsPerMonth: Number.POSITIVE_INFINITY },
  FREE: { rehearsalsPerMonth: 10, draftsPerMonth: 15 },
  PRO: { rehearsalsPerMonth: 300, draftsPerMonth: 500 },
};

export class BillingError extends Error {
  readonly code: 'NOT_CONFIGURED' | 'CONFLICT' | 'PLAN_LIMIT' | 'PROVIDER_ERROR';
  constructor(message: string, code: BillingError['code']) { super(message); this.code = code; this.name = 'BillingError'; }
}

export interface BillingConfig { client: PaystackClient; proPlanCode: string; proAmountKobo: number; callbackUrl: string }

export function billingConfigFromEnv(env: Record<string, string | undefined> = process.env): BillingConfig | null {
  const secretKey = env.PAYSTACK_SECRET_KEY;
  const proPlanCode = env.PAYSTACK_PRO_PLAN_CODE;
  const proAmountKobo = Number(env.PAYSTACK_PRO_AMOUNT_KOBO);
  if (!secretKey || !proPlanCode || !/^PLN_[A-Za-z0-9]+$/.test(proPlanCode) || !Number.isInteger(proAmountKobo) || proAmountKobo <= 0) return null;
  const origin = env.APP_ORIGIN ?? 'http://127.0.0.1:3000';
  return { client: createPaystackClient(secretKey), proPlanCode, proAmountKobo, callbackUrl: `${origin}/account?billing=returned` };
}

interface AccountRow { plan: 'FREE' | 'PRO'; status: BillingStatus; customerCode: string | null; subscriptionCode: string | null; emailToken: string | null; currentPeriodEnd: string | null }

export class BillingService {
  private readonly database: DatabasePort;
  private readonly config: BillingConfig | null;
  private readonly now: () => Date;
  constructor(database: DatabasePort, config: BillingConfig | null, now: () => Date = () => new Date()) { this.database = database; this.config = config; this.now = now; }

  get enabled(): boolean { return this.config !== null; }

  private async account(userId: string, tenantId: string): Promise<AccountRow | undefined> {
    return this.database.queryOne<AccountRow>(`SELECT plan,status,customer_code AS "customerCode",subscription_code AS "subscriptionCode",
      subscription_email_token AS "emailToken",current_period_end AS "currentPeriodEnd" FROM billing_accounts WHERE user_id=$1 AND tenant_id=$2`, [userId, tenantId]);
  }

  /** PRO while the subscription is active, or cancelled but still inside the paid period. */
  async plan(userId: string, tenantId: string): Promise<Plan> {
    if (!this.config) return 'SELF_HOSTED';
    const row = await this.account(userId, tenantId);
    if (!row || row.plan !== 'PRO') return 'FREE';
    if (row.status === 'ACTIVE') return 'PRO';
    if (row.status === 'NON_RENEWING' && row.currentPeriodEnd && Date.parse(row.currentPeriodEnd) > this.now().getTime()) return 'PRO';
    return 'FREE';
  }

  private monthStart(): string {
    const now = this.now();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  }

  async usage(userId: string, tenantId: string): Promise<{ rehearsals: number; drafts: number }> {
    const since = this.monthStart();
    const [rehearsals, drafts] = await Promise.all([
      this.database.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM prefill_rehearsals WHERE user_id=$1 AND tenant_id=$2 AND created_at>=$3', [userId, tenantId, since]),
      this.database.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM generated_materials WHERE user_id=$1 AND tenant_id=$2 AND created_at>=$3', [userId, tenantId, since]),
    ]);
    return { rehearsals: Number(rehearsals?.n ?? 0), drafts: Number(drafts?.n ?? 0) };
  }

  /** Throws PLAN_LIMIT when this month's allowance for the action is used up. */
  async assertWithinLimit(userId: string, tenantId: string, kind: 'rehearsal' | 'draft'): Promise<void> {
    const plan = await this.plan(userId, tenantId);
    if (plan === 'SELF_HOSTED') return;
    const used = await this.usage(userId, tenantId);
    const limit = kind === 'rehearsal' ? PLAN_LIMITS[plan].rehearsalsPerMonth : PLAN_LIMITS[plan].draftsPerMonth;
    if ((kind === 'rehearsal' ? used.rehearsals : used.drafts) >= limit) {
      throw new BillingError(plan === 'FREE' ? `You have used this month's ${limit} free ${kind}s. Upgrade to Pro for more.` : `You have reached this month's ${limit} ${kind}s.`, 'PLAN_LIMIT');
    }
  }

  async summary(userId: string, tenantId: string) {
    const plan = await this.plan(userId, tenantId);
    const row = this.config ? await this.account(userId, tenantId) : undefined;
    const limits = PLAN_LIMITS[plan];
    return {
      billingEnabled: this.enabled, plan, status: row?.status ?? 'INACTIVE', currentPeriodEnd: row?.currentPeriodEnd ?? null,
      canCancel: Boolean(row?.subscriptionCode && row.status === 'ACTIVE'),
      limits: { rehearsalsPerMonth: Number.isFinite(limits.rehearsalsPerMonth) ? limits.rehearsalsPerMonth : null, draftsPerMonth: Number.isFinite(limits.draftsPerMonth) ? limits.draftsPerMonth : null },
      usage: await this.usage(userId, tenantId),
    };
  }

  /** Starts a Paystack hosted checkout for Pro. The plan only changes when the webhook confirms payment. */
  async startCheckout(userId: string, tenantId: string, email: string): Promise<{ authorizationUrl: string }> {
    if (!this.config) throw new BillingError('Billing is not configured on this server.', 'NOT_CONFIGURED');
    if (await this.plan(userId, tenantId) === 'PRO') throw new BillingError('You are already on Pro.', 'CONFLICT');
    let checkout: { authorizationUrl: string; reference: string };
    try {
      checkout = await this.config.client.initializeTransaction({ email, amountKobo: this.config.proAmountKobo, planCode: this.config.proPlanCode,
        callbackUrl: this.config.callbackUrl, metadata: { userId, tenantId } });
    } catch { throw new BillingError('Paystack could not start the checkout. Try again shortly.', 'PROVIDER_ERROR'); }
    await this.database.execute('INSERT INTO billing_checkouts(reference,user_id,tenant_id,plan,created_at) VALUES($1,$2,$3,$4,$5)',
      [checkout.reference, userId, tenantId, 'PRO', this.now().toISOString()]);
    return { authorizationUrl: checkout.authorizationUrl };
  }

  /** Stops renewal. Pro stays until the paid period ends; Paystack's subscription.disable webhook finishes it. */
  async cancel(userId: string, tenantId: string): Promise<void> {
    if (!this.config) throw new BillingError('Billing is not configured on this server.', 'NOT_CONFIGURED');
    const row = await this.account(userId, tenantId);
    if (!row?.subscriptionCode || !row.emailToken || row.status !== 'ACTIVE') throw new BillingError('There is no active subscription to cancel.', 'CONFLICT');
    try { await this.config.client.disableSubscription({ code: row.subscriptionCode, emailToken: row.emailToken }); }
    catch { throw new BillingError('Paystack could not cancel the subscription. Try again shortly.', 'PROVIDER_ERROR'); }
    await this.database.execute(`UPDATE billing_accounts SET status='NON_RENEWING',updated_at=$1 WHERE user_id=$2 AND tenant_id=$3`, [this.now().toISOString(), userId, tenantId]);
  }

  /**
   * Applies one verified webhook. Idempotent per delivery body; events that don't map to a known user are
   * recorded and ignored. Returns whether the event changed anything.
   */
  async handleWebhook(rawBody: Buffer): Promise<{ applied: boolean; duplicate: boolean }> {
    if (!this.config) return { applied: false, duplicate: false };
    const event = JSON.parse(rawBody.toString('utf8')) as { event?: string; data?: Record<string, any> };
    const type = typeof event.event === 'string' ? event.event : 'unknown';
    const data = event.data ?? {};
    const hash = createHash('sha256').update(rawBody).digest('hex');
    const now = this.now().toISOString();
    const proPlan = this.config.proPlanCode;
    return this.database.transaction(async (tx) => {
      const recorded = await tx.execute('INSERT INTO billing_events(event_hash,event_type,received_at) VALUES($1,$2,$3) ON CONFLICT(event_hash) DO NOTHING', [hash, type, now]);
      if (!recorded.changes) return { applied: false, duplicate: true };

      const customerCode: string | undefined = data.customer?.customer_code;
      const owner = await (async () => {
        const reference: string | undefined = data.reference;
        if (reference) {
          const checkout = await tx.queryOne<{ userId: string; tenantId: string }>('SELECT user_id AS "userId",tenant_id AS "tenantId" FROM billing_checkouts WHERE reference=$1', [reference]);
          if (checkout) return checkout;
        }
        const code: string | undefined = data.subscription_code ?? data.subscription?.subscription_code;
        if (code) {
          const bySubscription = await tx.queryOne<{ userId: string; tenantId: string }>('SELECT user_id AS "userId",tenant_id AS "tenantId" FROM billing_accounts WHERE subscription_code=$1', [code]);
          if (bySubscription) return bySubscription;
        }
        if (customerCode) {
          return tx.queryOne<{ userId: string; tenantId: string }>('SELECT user_id AS "userId",tenant_id AS "tenantId" FROM billing_accounts WHERE customer_code=$1', [customerCode]);
        }
        return undefined;
      })();
      if (!owner) return { applied: false, duplicate: false };

      await tx.execute(`INSERT INTO billing_accounts(user_id,tenant_id,created_at,updated_at) VALUES($1,$2,$3,$3) ON CONFLICT(user_id,tenant_id) DO NOTHING`, [owner.userId, owner.tenantId, now]);
      const set = async (fields: Record<string, unknown>) => {
        const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
        const assignments = entries.map(([column], index) => `${column}=$${index + 1}`).join(',');
        await tx.execute(`UPDATE billing_accounts SET ${assignments},updated_at=$${entries.length + 1} WHERE user_id=$${entries.length + 2} AND tenant_id=$${entries.length + 3}`,
          [...entries.map(([, value]) => value), now, owner.userId, owner.tenantId]);
      };
      const planCode: string | undefined = data.plan?.plan_code ?? data.subscription?.plan?.plan_code;
      const isPro = planCode === proPlan;
      switch (type) {
        case 'charge.success':
          await set({ customer_code: customerCode, ...(isPro ? { plan: 'PRO', status: 'ACTIVE' } : {}) });
          return { applied: true, duplicate: false };
        case 'subscription.create':
          if (!isPro) return { applied: false, duplicate: false };
          await set({ customer_code: customerCode, subscription_code: data.subscription_code, subscription_email_token: data.email_token,
            plan: 'PRO', status: 'ACTIVE', current_period_end: data.next_payment_date ?? undefined });
          return { applied: true, duplicate: false };
        case 'invoice.update':
          if (data.paid === true || data.status === 'success') await set({ status: 'ACTIVE', current_period_end: data.subscription?.next_payment_date ?? undefined });
          return { applied: true, duplicate: false };
        case 'invoice.payment_failed':
          await set({ status: 'PAST_DUE' });
          return { applied: true, duplicate: false };
        case 'subscription.not_renew':
          await set({ status: 'NON_RENEWING', current_period_end: data.next_payment_date ?? undefined });
          return { applied: true, duplicate: false };
        case 'subscription.disable':
          await set({ status: 'CANCELLED', plan: 'FREE', subscription_email_token: null });
          return { applied: true, duplicate: false };
        default:
          return { applied: false, duplicate: false };
      }
    });
  }

  /**
   * Operator override ("comp" a user to Pro, or take it back), used by the admin CLI, which audits it.
   * Refused while a Paystack subscription is live, so a manual change never fights the webhook.
   */
  async setPlanByAdmin(userId: string, tenantId: string, plan: 'FREE' | 'PRO'): Promise<void> {
    if (!this.config) throw new BillingError('Billing is off on this server, so every account is SELF_HOSTED with no limits.', 'NOT_CONFIGURED');
    const row = await this.account(userId, tenantId);
    if (row?.subscriptionCode && (row.status === 'ACTIVE' || row.status === 'NON_RENEWING')) {
      throw new BillingError('This user has a live Paystack subscription; change it in Paystack instead.', 'CONFLICT');
    }
    const now = this.now().toISOString();
    await this.database.execute(`INSERT INTO billing_accounts (user_id, tenant_id, plan, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)
      ON CONFLICT (user_id, tenant_id) DO UPDATE SET plan = excluded.plan, status = excluded.status, current_period_end = NULL, updated_at = excluded.updated_at`,
      [userId, tenantId, plan, plan === 'PRO' ? 'ACTIVE' : 'INACTIVE', now]);
  }

  /** Best-effort cancellation used by account deletion; never blocks deletion. */
  async cancelForDeletion(userId: string, tenantId: string): Promise<void> {
    if (!this.config) return;
    const row = await this.account(userId, tenantId);
    if (row?.subscriptionCode && row.emailToken && row.status !== 'CANCELLED') {
      await this.config.client.disableSubscription({ code: row.subscriptionCode, emailToken: row.emailToken }).catch(() => undefined);
    }
  }
}

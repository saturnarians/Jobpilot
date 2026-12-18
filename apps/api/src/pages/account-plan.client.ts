/** Browser script of the Plan page (account.ts). Only `import type` works here: nothing is bundled. */
import type { BillingService } from '../../../../packages/billing/src/billing-service.ts';

type Summary = Awaited<ReturnType<BillingService['summary']>>;

// Sections that used to be on this page; the Telegram bot and older links still point at them.
const MOVED: Record<string, string> = { '#mode': '/automation', '#own-ai': '/account/ai', '#telegram': '/account/connections', '#tokens': '/account/connections', '#data': '/account/data' };
const moved = MOVED[location.hash];
if (moved) location.replace(moved);

const { byId, el, api, act, start, day } = app;
const note = byId('plan-note');
const [upgrade, cancel] = [byId<HTMLButtonElement>('upgrade'), byId<HTMLButtonElement>('cancel')];

function show(info: Summary) {
  const of = (used: number, limit: number | null) => `${used.toLocaleString()} of ${limit === null ? 'unlimited' : limit.toLocaleString()}`;
  byId('plan').replaceChildren(...[['Plan', info.plan === 'SELF_HOSTED' ? 'Self-hosted (no limits)' : info.plan], ['Status', info.status], ['Renews or ends', day(info.currentPeriodEnd)],
    ['Form fills this month', of(info.usage.rehearsals, info.limits.rehearsalsPerMonth)], ['Drafts this month', of(info.usage.drafts, info.limits.draftsPerMonth)]]
    .flatMap(([label, value]) => [el('dt', label!), el('dd', value!)]));
  upgrade.hidden = !(info.billingEnabled && info.plan === 'FREE');
  cancel.hidden = !info.canCancel;
}

upgrade.addEventListener('click', () => void act(upgrade, note, 'Opening Paystack…', async () => {
  const { data } = await api<{ data: { authorizationUrl: string } }>('/api/v1/billing/checkout', 'POST', {});
  const target = new URL(data.authorizationUrl);
  if (target.protocol !== 'https:' || !/(^|\.)paystack\.(com|co)$/.test(target.hostname)) throw new Error('Unexpected checkout address.');
  location.assign(target.toString());
  return 'Opening Paystack…';
}));
cancel.addEventListener('click', () => {
  if (!confirm('Stop renewing Pro? You keep Pro until the end of the paid period.')) return;
  void act(cancel, note, 'Stopping…', async () => { show((await api<{ data: Summary }>('/api/v1/billing/cancel', 'POST', {})).data); return 'Renewal stopped.'; });
});

void start(async () => {
  show((await api<{ data: Summary }>('/api/v1/billing')).data);
  if (new URLSearchParams(location.search).get('billing') === 'returned') note.textContent = 'Thanks. Your plan updates as soon as Paystack confirms the payment.';
});

/** Browser script of the Overview page (dashboard.ts). Only `import type` works here: nothing is bundled. */
import type { Dashboard } from '../application/dashboard.ts';

const { byId, el, api, start, messageOf } = app;
const SHOWN = 5;

void start(async () => {
  const { data } = await api<{ data: Dashboard }>('/api/v1/dashboard');
  const { account, applications, queue, nextActions, suggestion } = data;
  byId('intro').textContent = `${account.email ?? 'Signed in'} · ${account.plan === 'SELF_HOSTED' ? 'Self-hosted, no limits' : `${account.plan} plan`}`;

  const number = (id: string, value: number, note: string) => { byId(id).textContent = value.toLocaleString(); byId(`${id}-note`).textContent = note; };
  number('kpi-fills', data.prefill.filter((run) => run.needsYou).length, 'right now');
  number('kpi-ready', queue.counts.READY, 'in your queue now');
  number('kpi-new', queue.counts.QUEUED, 'waiting in your queue');
  const { last7Days, previous7Days } = applications.started;
  number('kpi-started', last7Days, `last 7 days; ${previous7Days.toLocaleString()} in the 7 days before`);

  byId('action-list').replaceChildren(...nextActions.slice(0, SHOWN).map((action) => el('li', [
    el('a', action.title, { href: action.href }), el('p', action.detail, { class: 'muted' }),
  ], action.priority === 'high' ? { class: 'high' } : {})));
  byId('no-actions').hidden = nextActions.length > 0;
  byId('more-actions').hidden = nextActions.length <= SHOWN;

  byId('coach').hidden = !suggestion;
  if (suggestion) { byId('coach').dataset.id = suggestion.id; byId('coach-message').textContent = suggestion.message; }
});

async function decide(action: 'accept' | 'dismiss') {
  const buttons = document.querySelectorAll<HTMLButtonElement>('#coach button');
  for (const button of buttons) button.disabled = true;
  try {
    await api(`/api/v1/match-suggestions/${byId('coach').dataset.id}/${action}`, 'POST', {});
    byId('coach-note').textContent = action === 'accept' ? 'Done. Your search is re-scored on the next pass, usually within the hour.' : 'OK, no change.';
  } catch (error) {
    byId('coach-note').textContent = messageOf(error);
    for (const button of buttons) button.disabled = false;
  }
}
byId('coach-accept').addEventListener('click', () => void decide('accept'));
byId('coach-dismiss').addEventListener('click', () => void decide('dismiss'));

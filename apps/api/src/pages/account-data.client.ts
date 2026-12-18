/** Browser script of the Your data page (account.ts). Only `import type` works here: nothing is bundled. */
import type { SupportVisit } from '../../../../packages/identity/src/support-access-service.ts';

const { byId, el, api, act, start, messageOf } = app;
const remove = byId<HTMLButtonElement>('delete');

remove.addEventListener('click', () => void act(remove, byId('delete-note'), 'Deleting…', async () => {
  const confirmed = byId<HTMLInputElement>('delete-confirm').value.trim();
  if (confirmed !== 'DELETE MY ACCOUNT') throw new Error('Type DELETE MY ACCOUNT to confirm.');
  await api('/api/v1/account/delete', 'POST', { password: byId<HTMLInputElement>('delete-password').value, confirm: confirmed });
  location.assign('/login');
  return 'Your account was deleted.';
}));

void start(async () => {
  // A failed list must not hide the download and delete buttons.
  const visits = await api<{ data: SupportVisit[] }>('/api/v1/account/support-access').then(({ data }) => data.length
    ? data.map((visit) => `${new Date(visit.startedAt).toLocaleString()} to ${new Date(visit.endedAt).toLocaleTimeString()}: ${visit.reason}`)
    : ['No one has opened your account.'], (error: unknown) => [messageOf(error)]);
  byId('visits').replaceChildren(...visits.map((text) => el('li', text)));
});

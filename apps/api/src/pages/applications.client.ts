/** Browser script of the Applications page (applications.ts). Only `import type` works here: nothing is bundled. */
import type { ApplicationStatus, JobApplication } from '../../../../packages/contracts/src/application.ts';
import type { Level } from './app.client.ts';

const { byId, el, api, start, badge, day, list, messageOf } = app;
/** Label, color and the filter each status belongs to. */
const STATUS: Record<ApplicationStatus, readonly [string, Level, filter: string]> = {
  DRAFT: ['Draft', 'off', 'progress'], READY: ['Ready', 'active', 'progress'], QUEUED: ['Queued', 'off', 'progress'], RUNNING: ['In progress', 'active', 'progress'],
  NEEDS_REVIEW: ['Needs review', 'degraded', 'needs'], BLOCKED: ['Blocked', 'degraded', 'needs'], SUBMISSION_UNKNOWN: ['Not confirmed', 'degraded', 'needs'],
  SUBMITTED: ['Submitted', 'ok', 'submitted'], FAILED: ['Failed', 'down', 'stopped'], CANCELLED: ['Cancelled', 'off', 'stopped'],
};

/** Two presses, because the person cannot take it back here. */
function appliedButton(item: JobApplication): HTMLElement | string {
  if (item.status === 'SUBMITTED' || item.status === 'CANCELLED') return '';
  const name = `${item.jobTitle} at ${item.companyName}`;
  const button = el('button', 'I applied', { type: 'button', class: 'secondary', 'aria-label': `I applied: ${name}` });
  button.addEventListener('click', async () => {
    if (!button.dataset.confirm) {
      button.dataset.confirm = '1';
      button.textContent = 'Confirm';
      button.setAttribute('aria-label', `Confirm: I applied to ${name}`);
      byId('applied-note').textContent = `Press Confirm to mark ${name} as submitted. This cannot be undone here.`;
      return;
    }
    button.disabled = true;
    let message = `Marked ${name} as submitted.`;
    try { await api(`/api/v1/applications/${item.id}/applied`, 'POST', {}); await load(); }
    catch (error) { message = messageOf(error); button.disabled = false; }
    byId('applied-note').textContent = message;
  });
  return button;
}

const applications = list<JobApplication>({
  noun: ['application', 'applications'],
  text: (item) => `${item.jobTitle} ${item.companyName}`,
  matches: (item, filter) => filter === 'all' || STATUS[item.status][2] === filter,
  onDraw: () => { byId('applied-note').textContent = ''; },
  columns: [
    { label: 'Role', cell: (item) => el('span', item.jobTitle, { class: 'primary' }) },
    { label: 'Company', cell: (item) => item.companyName },
    { label: 'Status', cell: (item) => badge([STATUS[item.status][0], STATUS[item.status][1]]) },
    { label: 'Started', kind: 'wide', cell: (item) => day(item.createdAt) },
    { label: 'Updated', kind: 'date', cell: (item) => day(item.updatedAt) },
    { label: 'Record', cell: appliedButton },
  ],
});

async function load() { applications.show((await api<{ data: JobApplication[] }>('/api/v1/applications')).data); }
void start(load);

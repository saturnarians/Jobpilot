/** Browser script of the Queue page (queue.ts). Only `import type` works here: nothing is bundled. */
import type { QueueStatus } from '../../../../packages/scoring/src/scoring-service.ts';
import type { Level } from './app.client.ts';

/** A row of GET /api/v1/queue, the fields shown here. */
interface QueueItem {
  jobId: string; title: string; company: string; placeUnclear: boolean; score: number; status: QueueStatus; sessionId: string | null;
  preparedBy: 'USER' | 'PIPELINE' | null; fillState: string | null; fillStatus: string | null; applyUrl: string | null; sourceUrl: string | null;
}

const { byId, el, api, start, badge, list, messageOf } = app;
const STATUS: Record<QueueStatus, readonly [string, Level]> = { READY: ['Ready to review', 'ok'], QUEUED: ['New match', 'active'], PREPARING: ['Reading the page', 'off'],
  FAILED: ['Page not read', 'down'], APPROVED: ['Approved', 'ok'], DISMISSED: ['Dismissed', 'off'] };
/** What the form filler did with the job: its own state first, then the result of the fill. */
const FILL: Record<string, string> = { REQUESTED: 'Form fill started', UNSUPPORTED: 'Form not supported, apply by hand', NO_PROFILE: 'No profile to fill with', PLAN_LIMIT: 'Monthly fills used', ERROR: 'Form fill failed' };
const RESULT: Record<string, string> = { QUEUED: 'Form fill waiting', RUNNING: 'Filling the form', READY_FOR_REVIEW: 'Form filled; review and submit', NEEDS_USER_INPUT: 'Form needs your answers',
  BLOCKED: 'Form stopped at a sign-in or check', FAILED: 'Form fill failed', SUBMITTED: 'Submitted (confirmed)', SUBMISSION_UNKNOWN: 'Submission not confirmed' };
const PROBLEM: Record<string, string> = { DAILY_CAP: 'over today’s limit', NOT_READY: 'not ready yet', ALREADY_PREPARED: 'already prepared', NOT_FOUND: 'not in your queue', NO_URL: 'with no job page', PREPARE_REJECTED: 'whose page could not be read' };
/** To do: what the person can act on now comes first. */
const ORDER: QueueStatus[] = ['READY', 'QUEUED', 'FAILED', 'PREPARING', 'APPROVED'];
const ACTIONS = ['prepare', 'approve', 'dismiss'] as const;

/** Workday needs the person's own sign-in, so JobPilot never fills it on the server; the extension does it in their Chrome. */
function isWorkday(item: QueueItem): boolean {
  try { return /(^|\.)myworkday(jobs|site)\.com$/i.test(new URL(item.applyUrl || item.sourceUrl || '').hostname); } catch { return false; }
}
function detail(item: QueueItem): string {
  const fill = isWorkday(item) && item.status === 'READY' ? 'Workday: sign in and fill it with the extension'
    : item.fillStatus ? RESULT[item.fillStatus] : item.fillState ? FILL[item.fillState] : '';
  return [item.preparedBy === 'PIPELINE' ? 'Prepared automatically' : '', item.placeUnclear ? 'Location not confirmed' : '', fill ?? ''].filter(Boolean).join(' · ');
}

const boxes = () => [...document.querySelectorAll<HTMLInputElement>('#list-table tbody input[type=checkbox]')];
const selected = () => boxes().filter((box) => box.checked).map((box) => box.value);
const prepare = byId<HTMLButtonElement>('bulk-prepare');
const selectAll = byId<HTMLInputElement>('select-all');

function updateBulk() {
  const count = selected().length;
  for (const action of ACTIONS) byId<HTMLButtonElement>(`bulk-${action}`).disabled = count === 0;
  selectAll.checked = count > 0 && count === boxes().length;
  byId('bulk').hidden = boxes().length === 0;
  // Consent covers the jobs that were selected when it was shown, so a new selection asks again.
  if (prepare.dataset.confirm) { delete prepare.dataset.confirm; prepare.textContent = 'Prepare'; byId('bulk-note').textContent = ''; }
}

const queue = list<QueueItem>({
  noun: ['job', 'jobs'],
  text: (item) => `${item.title} ${item.company}`,
  matches: (item, filter) => filter === 'open' ? item.status !== 'APPROVED' : item.status === filter,
  onDraw: updateBulk,
  columns: [
    { label: 'Select', cell: (item) => {
      const box = el('input', '', { type: 'checkbox', value: item.jobId, 'aria-label': `Select ${item.title} at ${item.company}` });
      box.addEventListener('change', updateBulk);
      return box;
    } },
    { label: 'Role', cell: (item) => el('span', item.title, { class: 'primary' }) },
    { label: 'Company', cell: (item) => item.company },
    { label: 'Fit', kind: 'numeric', cell: (item) => `${item.score}/10` },
    { label: 'Status', cell: (item) => el('span', [badge(STATUS[item.status]), el('small', detail(item), { class: 'muted' })], { class: 'stack' }) },
    { label: 'Open', cell: (item) => item.sessionId
      ? el('a', item.status === 'READY' ? 'Review' : 'Open', { href: `/instant-apply/sessions/${item.sessionId}`, 'aria-label': `${item.status === 'READY' ? 'Review' : 'Open'} ${item.title} at ${item.company}` })
      : el('span', '—', { 'aria-label': 'Not prepared yet' }) },
  ],
});

async function load() {
  const { data, counts } = await api<{ data: QueueItem[]; counts: Record<QueueStatus, number> }>('/api/v1/queue?status=READY,QUEUED,PREPARING,FAILED,APPROVED');
  const total = ORDER.reduce((sum, status) => sum + counts[status], 0);
  byId('capped').hidden = total <= data.length;
  byId('capped').textContent = `Showing your ${data.length} best fits of ${total}. Dismiss some to see the rest.`;
  queue.show(data.sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || b.score - a.score));
}

async function bulk(action: typeof ACTIONS[number]) {
  const jobIds = selected();
  const note = byId('bulk-note');
  // Two presses: the first shows the consent statement, the second agrees to it.
  if (action === 'prepare' && !prepare.dataset.confirm) {
    prepare.dataset.confirm = '1';
    prepare.textContent = `I agree, prepare ${jobIds.length}`;
    note.textContent = 'I agree that JobPilot may retrieve and extract these public job pages for my review.';
    return;
  }
  for (const name of ACTIONS) byId<HTMLButtonElement>(`bulk-${name}`).disabled = true;
  note.textContent = 'Working…';
  let message: string;
  try {
    const { data } = await api<{ data: { succeeded: number; results: Array<{ ok: boolean; error?: string }> } }>('/api/v1/queue/bulk', 'POST',
      { action, jobIds, ...(action === 'prepare' ? { consent: { processJobPage: true, policyVersion: '1' } } : {}) });
    const problems = new Map<string, number>();
    for (const item of data.results) if (!item.ok && item.error) problems.set(item.error, (problems.get(item.error) ?? 0) + 1);
    message = [`${data.succeeded} done.`, ...[...problems].map(([code, count]) => `${count} ${PROBLEM[code] ?? code}.`)].join(' ');
    await load();
  } catch (error) { message = messageOf(error); updateBulk(); }
  note.textContent = message;
}

selectAll.addEventListener('change', () => { const { checked } = selectAll; for (const box of boxes()) box.checked = checked; updateBulk(); });
for (const action of ACTIONS) byId(`bulk-${action}`).addEventListener('click', () => void bulk(action));
void start(load);

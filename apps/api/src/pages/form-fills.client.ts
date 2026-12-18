/** Browser script of the Form fills page (form-fills.ts). Only `import type` works here: nothing is bundled. */
import type { Dashboard } from '../application/dashboard.ts';
import type { FillAccuracyService } from '../../../../packages/browser-prefill/src/fill-accuracy.ts';
import type { Level } from './app.client.ts';

type Run = Dashboard['prefill'][number];
type Accuracy = Awaited<ReturnType<FillAccuracyService['forUser']>>;

const { byId, el, api, start, badge, day, percent, fillTable, list } = app;
const STATUS: Record<Run['status'], readonly [string, Level]> = { QUEUED: ['Waiting', 'off'], RUNNING: ['Filling', 'active'], READY_FOR_REVIEW: ['Filled; review and submit', 'degraded'],
  NEEDS_USER_INPUT: ['Needs your answers', 'degraded'], BLOCKED: ['Stopped at a sign-in or check', 'degraded'], FAILED: ['Failed', 'down'],
  SUBMITTED: ['Submitted (confirmed)', 'ok'], SUBMISSION_UNKNOWN: ['Submission not confirmed', 'degraded'] };
const FILTERS: Record<string, (run: Run) => boolean> = { all: () => true, needs: (run) => run.needsYou, running: (run) => run.status === 'QUEUED' || run.status === 'RUNNING',
  submitted: (run) => run.status === 'SUBMITTED', failed: (run) => run.status === 'FAILED' };

const fills = list<Run>({
  noun: ['form fill', 'form fills'],
  text: (run) => run.site,
  matches: (run, filter) => FILTERS[filter]!(run),
  columns: [
    { label: 'Site', cell: (run) => el('span', run.site || '—', { class: 'primary' }) },
    { label: 'Result', cell: (run) => badge(STATUS[run.status]) },
    { label: 'Updated', kind: 'date', cell: (run) => day(run.updatedAt) },
    { label: 'Open', cell: (run) => el('a', 'Open', { href: `/instant-apply/sessions/${run.sessionId}`, 'aria-label': `Open the form on ${run.site || 'this site'}` }) },
  ],
});

function showAccuracy({ total, bySite }: Accuracy) {
  byId('accuracy').hidden = total.runs === 0;
  byId('accuracy-summary').textContent = [
    `JobPilot filled ${percent(total.coverage)} of the fields needing an answer on ${total.runs} ${total.runs === 1 ? 'form' : 'forms'}.`,
    total.reviewedRuns ? `${percent(total.accuracy)} of filled fields were correct on the ${total.reviewedRuns} you reviewed${total.aiReviewed ? ` (AI-matched fields: ${percent(total.aiAccuracy)})` : ''}.`
      : 'Review a filled form to measure how many were right.',
    total.didNotStick ? `${total.didNotStick} did not stay filled.` : '', total.blocked ? `${total.blocked} stopped at a sign-in or check.` : '',
  ].filter(Boolean).join(' ');
  fillTable(byId('accuracy-table'), [
    { label: 'Site', cell: (site) => el('span', site.name, { class: 'primary' }) },
    { label: 'Forms', kind: 'numeric', cell: (site) => String(site.runs) },
    { label: 'Filled by JobPilot', kind: 'numeric', cell: (site) => percent(site.coverage) },
    { label: 'Correct (reviewed)', kind: 'numeric', cell: (site) => site.reviewedRuns ? `${percent(site.accuracy)} (${site.reviewedRuns})` : 'Not reviewed' },
    { label: 'Left for you', kind: 'numeric', cell: (site) => String(site.leftForYou) },
  ], bySite.slice(0, 10));
}

void start(async () => {
  const [{ data }, accuracy] = await Promise.all([api<{ data: Dashboard }>('/api/v1/dashboard'), api<{ data: Accuracy }>('/api/v1/accuracy?days=30')]);
  const { usage, limits } = data.account;
  const used = (count: number, limit: number | null, what: string) => `${count.toLocaleString()}${limit === null ? '' : ` of ${limit.toLocaleString()}`} ${what}`;
  byId('usage').textContent = `This month: ${used(usage.rehearsals, limits.rehearsalsPerMonth, 'form fills')}, ${used(usage.drafts, limits.draftsPerMonth, 'drafts')}.`;
  fills.show(data.prefill);
  showAccuracy(accuracy.data);
});

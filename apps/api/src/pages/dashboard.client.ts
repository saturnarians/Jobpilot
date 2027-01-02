/** Browser script of the Overview page (dashboard.ts). Only `import type` works here: nothing is bundled. */
import type { Dashboard } from '../application/dashboard.ts';
import type { CvCheck } from '../../../../packages/ats-cv-check/src/check.ts';
import type { Listing } from '../../../../packages/opportunities/src/opportunity-service.ts';

const { byId, el, api, start, messageOf } = app;
const SHOWN = 3;
/** Browser storage can be switched off; then nothing is remembered. */
const remembered = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };

void start(async () => {
  const { data } = await api<{ data: Dashboard }>('/api/v1/dashboard');
  const { account, applications, queue, nextActions, suggestion } = data;
  // A new account starts with the setup page (docs/features/onboarding.md), until it is done or skipped.
  // An admin helping that person stays on the overview.
  if (account.role === 'USER' && !data.resume.exists && !queue.savedSearches && !applications.total && !remembered('jobpilot.setup') && !document.querySelector('.support-bar')) { location.replace('/welcome'); return new Promise<void>(() => {}); }
  const firstName = account.name?.split(' ')[0];
  byId('hero-title').textContent = firstName ? `Welcome back, ${firstName}` : 'Welcome to JobPilot';
  const settingUp = showSetup(data);
  byId('intro').textContent = `${account.email ?? 'Signed in'} · ${account.plan === 'SELF_HOSTED' ? 'Self-hosted, no limits' : `${account.plan} plan`}`;

  const number = (id: string, value: number, note: string) => { byId(id).textContent = value.toLocaleString(); byId(`${id}-note`).textContent = note; };
  number('kpi-fills', data.prefill.filter((run) => run.needsYou).length, 'right now');
  number('kpi-ready', queue.counts.READY, 'in your queue now');
  number('kpi-new', queue.counts.QUEUED, 'waiting in your queue');
  const { last7Days, previous7Days } = applications.started;
  number('kpi-started', last7Days, `last 7 days; ${previous7Days.toLocaleString()} in the 7 days before`);

  // The setup bar already asks for these.
  const actions = settingUp ? nextActions.filter((action) => !['resume', 'saved-search'].includes(action.id)) : nextActions;
  byId('action-list').replaceChildren(...actions.slice(0, SHOWN).map((action) => el('li', [
    el('a', action.title, { href: action.href }), el('p', action.detail, { class: 'muted' }),
  ], action.priority === 'high' ? { class: 'high' } : {})));
  byId('no-actions').hidden = actions.length > 0;
  byId('more-actions').hidden = actions.length <= SHOWN;

  byId('coach').hidden = !suggestion;
  if (suggestion) { byId('coach').dataset.id = suggestion.id; byId('coach-message').textContent = suggestion.message; }
  // Not waited for: the rest of the page never depends on the CV score.
  if (data.resume.exists) void showCvScore();
  void showClosingSoon();
});

/** The next deadlines: saved opportunities first, then ones matching the Opportunities page's defaults. Hidden when none. */
async function showClosingSoon() {
  try {
    const { data } = await api<{ data: { items: Listing[]; warnDays: number } }>('/api/v1/opportunities/closing-soon');
    if (!data.items.length) return;
    byId('closing-card-intro').textContent = `Deadlines in the next ${data.warnDays} days. You write each application yourself.`;
    byId('closing-card-list').replaceChildren(...data.items.map((item) => el('li', [
      el('a', item.title, { href: item.officialUrl, rel: 'noopener noreferrer', target: '_blank' }),
      el('p', `${item.provider} · ${item.daysLeft === 0 ? 'closes today' : item.daysLeft === 1 ? 'closes tomorrow' : `${item.daysLeft} days left`}${item.saved ? ' · saved' : ''}`, { class: 'muted' }),
    ], item.daysLeft !== null && item.daysLeft <= 3 ? { class: 'high' } : {})));
    byId('closing-card').hidden = false;
  } catch { /* the card stays hidden; the Opportunities page says what went wrong */ }
}

const LEVELS: Record<CvCheck['level'], string> = { ENTRY: 'Entry level', MID: 'Mid level', SENIOR: 'Senior' };

/** The CV score and the three checks that would gain the most points. Hidden if the check fails: the full page says why. */
async function showCvScore() {
  try {
    const { data } = await api<{ data: CvCheck }>('/api/v1/cv-check');
    byId('cv-card-total').textContent = String(data.score);
    byId<HTMLMeterElement>('cv-card-meter').value = data.score;
    byId('cv-card-level').textContent = LEVELS[data.level];
    const gains = data.checks.filter((check) => check.points < check.max && check.issues.length)
      .sort((a, b) => (b.max - b.points) - (a.max - a.points)).slice(0, SHOWN);
    byId('cv-card-fixes').replaceChildren(...gains.map((check) => {
      const issue = check.issues[0]!;
      return el('li', [el('a', check.title, { href: issue.edit }), el('p', `${issue.fix} Up to ${Math.round((check.max - check.points) * 10) / 10} points.`, { class: 'muted' })]);
    }));
    byId('cv-card-none').hidden = gains.length > 0;
    byId('cv-card').hidden = false;
  } catch { byId('cv-card').hidden = true; }
}

/** The steps left before JobPilot can find and fill jobs. Returns whether the bar is showing. */
function showSetup({ resume, queue, applications }: Dashboard): boolean {
  const steps = [
    { text: 'Resume', action: 'Add your resume', done: resume.exists, href: '/welcome' }, { text: 'Job search', action: 'Set up a search', done: queue.savedSearches > 0, href: resume.exists ? '/welcome' : '/jobs' },
    { text: 'First application', action: 'Pick a job', done: applications.total > 0, href: '/jobs?view=recommended' },
  ];
  const left = steps.filter((step) => !step.done);
  const showing = left.length > 0 && remembered('jobpilot.setup-bar') !== 'hidden';
  byId('setup-bar').hidden = !showing;
  if (!showing) return false;
  byId('setup-title').textContent = left.length === 1 ? 'One step left' : `${left.length} steps left to finish setting up`;
  byId<HTMLProgressElement>('setup-progress').value = steps.length - left.length;
  byId('setup-steps').replaceChildren(...steps.map((step) => el('span', `${step.done ? '✓ ' : ''}${step.text}`, { class: step.done ? 'chip done' : 'chip' })));
  const next = byId<HTMLAnchorElement>('setup-next');
  next.href = left[0]!.href;
  next.textContent = left[0]!.action;
  return true;
}
byId('setup-hide').addEventListener('click', () => {
  byId('setup-bar').hidden = true;
  try { localStorage.setItem('jobpilot.setup-bar', 'hidden'); } catch { /* storage is off: it is back on the next visit */ }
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

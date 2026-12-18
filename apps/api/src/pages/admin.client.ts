/** Browser script of the admin pages (admin.ts): each page loads its own reports. Only `import type` works here: nothing is bundled. */
import type { AdminAgent } from '../../../../packages/agents/src/agent-service.ts';
import type { FillAccuracyService } from '../../../../packages/browser-prefill/src/fill-accuracy.ts';
import type { AuditEntry } from '../../../../packages/identity/src/user-admin-service.ts';
import type { MatchReport } from '../../../../packages/observability/src/matches.ts';
import type { RetentionReport } from '../../../../packages/observability/src/retention.ts';
import type { StatusReport } from '../../../../packages/observability/src/status.ts';
import type { CoachStats } from '../../../../packages/scoring/src/match-coach.ts';
import type { Role } from '../../../../packages/identity/src/auth-service.ts';

/** ApiPersistence.listJobSources() returns loose records, so the part used here is written down. */
interface Source { name: string; enabled: boolean | number; status: string | null; lastFetchedAt: string | null }
interface Admin { email: string; role: Role; suspended: boolean; you: boolean; hasPassword: boolean }
type Cell = Node | string;

const { byId, el, api, act, start, badge, percent, fillTable, list, messageOf } = app;
const field = (id: string) => byId<HTMLInputElement>(id);
const when = (value: string | null) => value ? new Date(value).toLocaleString() : '—';
const ago = (seconds: number) => seconds < 90 ? `${seconds} s ago` : seconds < 5400 ? `${Math.round(seconds / 60)} min ago` : seconds < 172_800 ? `${Math.round(seconds / 3600)} h ago` : `${Math.round(seconds / 86_400)} days ago`;
const duration = (seconds: number) => seconds <= 0 ? '—' : seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
const main = (text: string) => el('span', text, { class: 'primary' });
const LEVELS = { OK: ['OK', 'ok'], DEGRADED: ['Needs attention', 'degraded'], DOWN: ['Down', 'down'], OFF: ['Off', 'off'] } as const;

/** Reads one report. The status report answers 503 when something is down, with the report in it. */
async function get<T>(path: string): Promise<T> {
  const response = await fetch(path).catch(() => { throw new Error('JobPilot could not be reached. Check your connection and try again.'); });
  if (response.status === 401) { location.replace('/login'); return new Promise<T>(() => {}); }
  if (response.status === 403) throw new Error('This page is for admins. Ask an admin to run: pnpm admin users role <your email> ADMIN');
  const result = await response.json().catch(() => ({})) as { data?: T; error?: { message?: string } };
  if (!result.data) throw new Error(result.error?.message || 'JobPilot could not load this. Try again in a moment.');
  return result.data;
}

/** Fills a table from admin.ts table(); the headings there become the labels on a phone. */
function fill(id: string, rows: Cell[][]) {
  const heads = [...document.querySelectorAll(`#${id} thead th`)];
  fillTable(byId(id), heads.map((head, index) => ({ label: head.textContent!, cell: (row: Cell[]) => row[index] ?? '', ...(head.className === 'numeric' ? { kind: 'numeric' as const } : {}) })), rows);
  const none = document.getElementById(id + '-none');
  if (none) { none.hidden = rows.length > 0; byId(id).hidden = rows.length === 0; }
}
const stats = (id: string, values: Array<[string, string | number | null]>) =>
  byId(id).replaceChildren(...values.map(([label, value]) => el('div', [el('dt', label), el('dd', String(value ?? '—'))])));

async function health() {
  const report = await get<StatusReport>('/api/v1/admin/status');
  byId('overall').replaceChildren(badge(LEVELS[report.level]));
  byId('checked').textContent = when(report.checkedAt);
  fill('components', report.components.filter((item) => !item.name.startsWith('queue:')).map((item) => [main(item.name), item.detail, badge(LEVELS[item.level])]));
}

async function queues() {
  const report = await get<StatusReport>('/api/v1/admin/status');
  fill('queue-table', report.queues.map((queue) => [main(queue.name), String(queue.ready), duration(queue.oldestReadySeconds), String(queue.running), String(queue.stuck), String(queue.failed24h)]));
  fill('beat-table', report.heartbeats.map((beat) => [main(beat.service), `Heard from ${ago(Math.round((Date.parse(report.checkedAt) - Date.parse(beat.lastSeenAt)) / 1000))}`, `Since ${when(beat.startedAt)}`]));
}

async function users() {
  const report = await get<RetentionReport>('/api/v1/admin/retention?weeks=8');
  stats('user-summary', [['Accounts', report.totalUsers], ['Active today', report.active.day], ['Active this week', report.active.week], ['Active in 30 days', report.active.month],
    ['Daily ÷ monthly', percent(report.active.stickiness)], ['New in 7 days', report.signups.week], ['New in 30 days', report.signups.month]]);
  const row = (cells: string[], attributes: Record<string, string> = {}) => el('tr', cells.map((cell, index) => index ? el('td', cell, { class: 'numeric' }) : el('th', cell, { scope: 'row' })), attributes);
  document.querySelector('#cohorts thead')!.replaceChildren(el('tr', ['Signup week', 'Users', ...report.average.map((_, index) => `Week ${index + 1}`)].map((text) => el('th', text, { scope: 'col' }))));
  document.querySelector('#cohorts tbody')!.replaceChildren(...report.cohorts.map((cohort) => row([cohort.week, String(cohort.users), ...cohort.retained.map(percent)])),
    row(['Average', '', ...report.average.map(percent)], { class: 'total' }));
}

async function results() {
  const [matches, forms] = await Promise.all([get<MatchReport & { coach: CoachStats }>('/api/v1/admin/matches?days=7'),
    get<Awaited<ReturnType<FillAccuracyService['forOperators']>>>('/api/v1/admin/accuracy?days=30')]);
  byId('matches-summary').textContent = matches.searching
    ? `${matches.searching} of ${matches.users} users have an active saved search.${matches.notSearching ? ` ${matches.notSearching} have none, so JobPilot is not looking for them.` : ''}`
    : 'Nobody has an active saved search yet, so there are no matches to count.';
  stats('match-stats', matches.searching ? [['Median (typical user)', matches.median], ['Average', matches.average], ['90% get at most', matches.p90],
    ['Zero matches', `${matches.zero} (${percent(matches.zeroShare)})`], ['Total queued', matches.total]] : []);
  const { coach } = matches;
  byId('coach-summary').textContent = `Match coach: ${coach.offered} suggestions offered, ${coach.accepted} applied, ${coach.dismissed} declined, ${coach.pending} waiting${coach.expired ? `, ${coach.expired} expired` : ''}.`;
  fill('match-table', matches.distribution.map((bucket) => [main(bucket.range), String(bucket.users)]));
  const { total } = forms;
  byId('forms-summary').textContent = total.runs ? `${forms.users} people filled ${total.runs} forms. JobPilot filled ${percent(total.coverage)} of the fields that needed an answer; ${total.accuracy === null ? 'nobody has reviewed a fill yet' : `${percent(total.accuracy)} of reviewed fills were correct`}.`
    : 'No forms filled in the last 30 days.';
  byId('portal-table').hidden = !forms.byPortal.length;
  fill('portal-table', forms.byPortal.map((portal) => [main(portal.name), String(portal.runs), percent(portal.coverage), percent(portal.accuracy), String(portal.blocked)]));
}

async function sources() {
  const failing = (source: Source) => !!source.enabled && !!source.status && !['OK', 'NOT_MODIFIED', 'QUOTA_EXCEEDED'].includes(source.status);
  sourceList ??= list<Source>({
    columns: [{ label: 'Source', cell: (source) => main(source.name) }, { label: 'Status', cell: (source) => source.status ?? 'Not fetched yet' }, { label: 'Last fetched', cell: (source) => when(source.lastFetchedAt), kind: 'date' }],
    text: (source) => `${source.name} ${source.status ?? ''}`, noun: ['source', 'sources'],
    matches: (source, filter) => filter === 'FAILING' ? failing(source) : filter === 'ENABLED' ? !!source.enabled : !source.enabled,
  });
  const all = await get<Source[]>('/api/v1/admin/job-sources/health');
  const enabled = all.filter((source) => source.enabled);
  byId('intro').textContent = `${enabled.length} sources enabled, ${enabled.filter(failing).length} not succeeding on their last attempt.`;
  sourceList.show(all);
}
let sourceList: ReturnType<typeof list<Source>> | undefined;

async function audit() {
  const within = (entry: AuditEntry, days: number) => Date.now() - Date.parse(entry.createdAt) < days * 86_400_000;
  const details = (entry: AuditEntry) => Object.entries(entry.details ?? {}).map(([key, value]) => `${key}: ${value}`).join(', ');
  auditList ??= list<AuditEntry>({
    columns: [{ label: 'Action', cell: (entry) => main(entry.action) }, { label: 'Details', cell: details }, { label: 'Who', cell: (entry) => entry.actor },
      { label: 'Account', cell: (entry) => entry.targetUserId?.slice(0, 8) ?? '—' }, { label: 'When', cell: (entry) => when(entry.createdAt), kind: 'date' }],
    text: (entry) => `${entry.action} ${entry.actor} ${entry.targetUserId ?? ''} ${details(entry)}`, noun: ['action', 'actions'],
    matches: (entry, filter) => filter === 'ALL' || within(entry, filter === 'DAY' ? 1 : 7),
  });
  auditList.show(await get<AuditEntry[]>('/api/v1/admin/audit-log?limit=500'));
}
let auditList: ReturnType<typeof list<AuditEntry>> | undefined;

function showAgents(agents: AdminAgent[]) {
  fill('agent-table', agents.map((agent) => {
    const button = el('button', agent.enabled ? 'Turn off' : 'Turn on', { type: 'button', class: 'secondary', 'aria-label': `${agent.enabled ? 'Turn off' : 'Turn on'} ${agent.name} for everyone` });
    button.addEventListener('click', () => void act(button, byId('agent-note'), 'Saving…', async () => {
      showAgents((await api<{ data: AdminAgent[] }>(`/api/v1/admin/agents/${agent.id}`, 'PUT', { enabled: !agent.enabled })).data);
      // The table was redrawn, so put the keyboard back where it was.
      document.querySelector<HTMLElement>(`#agent-table button[aria-label$="${CSS.escape(agent.name)} for everyone"]`)?.focus();
      return `${agent.name} is ${agent.enabled ? 'off' : 'on'} for everyone.`;
    }));
    return [main(agent.name), badge(agent.enabled ? ['On', 'ok'] : ['Off', 'off']), String(agent.runs24h), String(agent.usersOff), String(agent.usersBlocked), button];
  }));
  const pick = byId<HTMLSelectElement>('agent-pick');
  if (!pick.options.length) pick.replaceChildren(...agents.map((agent) => el('option', agent.name, { value: agent.id })));
}
const agents = async () => showAgents(await get<AdminAgent[]>('/api/v1/admin/agents'));

async function accounts() {
  if ((await get<{ role: Role }>('/api/v1/auth/me')).role !== 'SUPERADMIN') {
    await get('/api/v1/admin/agents'); // refuses anyone who is not an admin, so they see why instead of a form that cannot work
    return;
  }
  const admins = await get<Admin[]>('/api/v1/admin/admins');
  fill('admin-table', admins.map((admin) => [main(admin.email + (admin.you ? ' (you)' : '')), admin.role === 'SUPERADMIN' ? 'Superadmin' : 'Admin', admin.suspended ? 'Suspended' : 'Active']));
  if (admins.some((admin) => admin.you && !admin.hasPassword)) {
    byId('admin-proof-label').textContent = 'Your own account email, to confirm (sign in with Google within the last 15 minutes)';
    field('admin-proof').type = 'email';
  }
  byId('admins').hidden = false;
}

/** Runs what a form does when one of its buttons is pressed; every button is off until it ends. */
function onSubmit(id: string, note: string, working: string, work: (pressed: string) => Promise<string>) {
  const form = document.getElementById(id) as HTMLFormElement | null;
  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const buttons = form.querySelectorAll('button');
    const pressed = (event.submitter as HTMLButtonElement | null)?.value ?? '';
    buttons.forEach((button) => { button.disabled = true; });
    byId(note).textContent = working;
    try { byId(note).textContent = await work(pressed); } catch (error) { byId(note).textContent = messageOf(error); }
    finally { form.querySelectorAll<HTMLInputElement>('input[autocomplete=current-password]').forEach((proof) => { proof.value = ''; }); buttons.forEach((button) => { button.disabled = false; }); }
  });
}
onSubmit('agent-form', 'agent-result', 'Saving…', async (pressed) => {
  const [email, pick, allowed] = [field('agent-email').value, byId<HTMLSelectElement>('agent-pick'), pressed === 'allow'];
  showAgents((await api<{ data: AdminAgent[] }>(`/api/v1/admin/agents/${pick.value}/users`, 'PUT', { email, allowed })).data);
  return `${pick.selectedOptions[0]!.textContent} is ${allowed ? 'allowed' : 'blocked'} for ${email}.`;
});
onSubmit('support-form', 'support-result', 'Opening…', async () => {
  const access = (await api<{ data: unknown }>('/api/v1/admin/support-access', 'POST', { email: field('support-email').value, reason: field('support-reason').value, password: field('support-proof').value })).data;
  sessionStorage.setItem('jobpilot_support', JSON.stringify(access));
  location.assign('/dashboard');
  return 'Opening…';
});
onSubmit('admin-form', 'admin-result', 'Saving…', async (pressed) => {
  // Enter in a box presses the first button, "Make admin".
  const changed = (await api<{ data: { email: string; role: Role } }>('/api/v1/admin/admins', 'POST', { email: field('admin-email').value, role: pressed || 'ADMIN', password: field('admin-proof').value })).data;
  field('admin-email').value = '';
  accounts().catch(() => {}); // the change is saved; a list that cannot refresh must not say otherwise
  return changed.role === 'ADMIN' ? `${changed.email} is now an admin.` : `${changed.email} is no longer an admin.`;
});

const PAGES: Record<string, () => Promise<void>> = { '/admin': health, '/admin/queues': queues, '/admin/users': users, '/admin/results': results, '/admin/sources': sources, '/admin/agents': agents, '/admin/accounts': accounts, '/admin/audit': audit };
// Admin was one page: links to its sections lead to the page that has them now.
const MOVED: Record<string, string> = { '#queues': 'queues', '#users': 'users', '#matches': 'results', '#forms': 'results', '#sources': 'sources', '#agents': 'agents', '#support': 'accounts', '#admins': 'accounts', '#audit': 'audit' };
const moved = location.pathname === '/admin' ? MOVED[location.hash] : undefined;
if (moved) location.replace('/admin/' + moved);
else {
  const load = PAGES[location.pathname]!;
  void start(load);
  if (load === health || load === queues) setInterval(() => { load().catch(() => {}); }, 60_000);
}

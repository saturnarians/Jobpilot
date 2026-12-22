/**
 * Admin pages (docs/operations/admin-guide.md): read-only reports for admins, plus opening a user's account for
 * support, switching agents off, and, for superadmins, adding and removing admins. All data comes from the
 * /api/v1/admin/* routes, which check the role on every request; these pages hold no data themselves.
 * Other changes (superadmins, suspensions, plans, deletions) stay on the server's command line on purpose.
 */
import { clientScript, page } from './layout.ts';
import { frame, listMarkup, subnav, tableHead } from './list.ts';

const script = clientScript('app.client.ts') + clientScript('admin.client.ts');
const TABS = [['/admin', 'Health'], ['/admin/queues', 'Queues'], ['/admin/users', 'Users'], ['/admin/results', 'Results'], ['/admin/sources', 'Job sources'],
  ['/admin/agents', 'Agents'], ['/admin/accounts', 'Accounts'], ['/admin/audit', 'Audit log']] as const;

function adminPage(path: typeof TABS[number][0], title: string, intro: string, content: string): { html: string; nonce: string } {
  return page(subnav('Admin', TABS, path) + frame(title, intro, content), script, `Admin: ${title}`, '/admin');
}

/** A table admin.client.ts fills in, and what to say when it has no rows. */
const table = (id: string, caption: string, columns: Parameters<typeof tableHead>[0], none = '') => `<table id="${id}" class="cards-on-phone" role="table"><caption class="visually-hidden">${caption}</caption>${tableHead(columns)}<tbody role="rowgroup"></tbody></table>${none ? `<p id="${id}-none" class="empty" hidden>${none}</p>` : ''}`;
const numeric = (...names: string[]) => names.map((name) => ({ numeric: name }));

export function renderAdminPage(): { html: string; nonce: string } {
  return adminPage('/admin', 'Health', 'Is everything running? Refreshes every minute.', `<section aria-labelledby="health-heading"><h2 id="health-heading">Modules <span id="overall"></span></h2>
<p class="muted">Checked <span id="checked">—</span></p>${table('components', 'Status of each module', ['Module', 'Detail', 'Status'])}</section>`);
}

export function renderAdminQueuesPage(): { html: string; nonce: string } {
  return adminPage('/admin/queues', 'Queues', 'Is work getting done, or piling up? Refreshes every minute.', `<section aria-labelledby="queues-heading"><h2 id="queues-heading">Waiting and running</h2>${table('queue-table', 'Work queues', ['Queue', ...numeric('Waiting', 'Oldest waiting', 'Running', 'Stuck', 'Failed (24 h)')])}</section>
<section aria-labelledby="beats-heading"><h2 id="beats-heading">Background processes</h2>${table('beat-table', 'Last heartbeat of each background process', ['Process', 'Last heard from', 'Running since'], 'No background process has reported yet.')}</section>`);
}

export function renderAdminUsersPage(): { html: string; nonce: string } {
  return adminPage('/admin/users', 'Users and retention', 'Do people come back? Totals only; admins are not counted.', `<section aria-label="Users"><dl id="user-summary" class="stats"></dl></section>
<section tabindex="0" aria-labelledby="cohorts-heading"><h2 id="cohorts-heading">Retention by signup week</h2>
<table id="cohorts"><caption>Share of each signup week still active N weeks later (— = not reached yet)</caption><thead></thead><tbody></tbody></table></section>`);
}

export function renderAdminResultsPage(): { html: string; nonce: string } {
  return adminPage('/admin/results', 'Matches and form filling', 'Does JobPilot do good work? Totals only.', `<section aria-labelledby="matches-heading"><h2 id="matches-heading">Matches per user, last 7 days</h2>
<p id="matches-summary"></p><dl id="match-stats" class="stats"></dl><p id="coach-summary" class="muted"></p>
<details><summary>How many users got how many matches</summary>${table('match-table', 'Users with an active saved search, by how many jobs were queued for them', ['Matches', ...numeric('Users')])}</details></section>
<section aria-labelledby="forms-heading"><h2 id="forms-heading">Form filling, last 30 days</h2>
<p id="forms-summary"></p>${table('portal-table', 'Form filling by portal', ['Portal', ...numeric('Forms', 'Filled by JobPilot', 'Correct (reviewed)', 'Blocked')])}</section>`);
}

export function renderAdminSourcesPage(): { html: string; nonce: string } {
  return adminPage('/admin/sources', 'Job sources', 'Where jobs come from, and which sources are failing.', listMarkup({ caption: 'Job sources', searchLabel: 'Search sources', filterLabel: 'Show',
    filters: [['FAILING', 'Failing'], ['ENABLED', 'All enabled'], ['OFF', 'Turned off']], columns: ['Source', 'Status', 'Last fetched'],
    first: '<p>All enabled sources are succeeding.</p>' }));
}

export function renderAdminAgentsPage(): { html: string; nonce: string } {
  return adminPage('/admin/agents', 'Agents', 'They act as one user at a time. Off here means off for everyone. On here only allows an agent: each user still turns it on for their own account under <a href="/automation/agents">Automation → Agents</a>.', `<section aria-label="Agents on this server">${table('agent-table', 'Agents on this server', ['Agent', 'Server', ...numeric('Runs (24 h)', 'Off by users', 'Blocked by admins'), { hiddenLabel: 'Change' }])}<p id="agent-note" role="status"></p></section>
<section aria-labelledby="agent-user-heading"><h2 id="agent-user-heading">Allow or block an agent for one user</h2>
<form id="agent-form"><div class="form-grid"><div><label for="agent-email">Email of the user</label><input id="agent-email" type="email" autocomplete="off" required></div>
<div><label for="agent-pick">Agent</label><select id="agent-pick"></select></div></div>
<p class="actions"><button type="submit" value="block">Block for this user</button> <button type="submit" value="allow" class="secondary">Allow again</button></p></form>
<p id="agent-result" role="status"></p></section>`);
}

export function renderAdminAccountsPage(): { html: string; nonce: string } {
  return adminPage('/admin/accounts', 'Accounts', 'Open someone’s account to help them. To suspend, export or delete one, use <code>pnpm admin</code> on the server.', `<section aria-labelledby="support-heading"><h2 id="support-heading">Open an account</h2>
<p class="muted">Work in someone's account for 30 minutes, in this tab, to help them. You can open accounts with a lower role than yours. Every change is recorded, and <strong>they can see the reason you give</strong>.</p>
<form id="support-form"><div class="form-grid"><div><label for="support-email">Email of the account to open</label><input id="support-email" type="email" autocomplete="off" required></div>
<div><label for="support-reason">Reason</label><input id="support-reason" maxlength="500" autocomplete="off" required></div>
<div class="wide"><label for="support-proof">Your password (if you sign in with Google: your own account email)</label><input id="support-proof" type="password" autocomplete="current-password" required></div></div>
<button type="submit">Open account</button></form><p id="support-result" role="status"></p></section>
<section id="admins" aria-labelledby="admins-heading" hidden><h2 id="admins-heading">Admins</h2>${table('admin-table', 'People with admin access', ['Email', 'Role', 'Status'])}
<h3>Add or remove an admin</h3>
<form id="admin-form"><div class="form-grid"><div><label for="admin-email">Email of the account to change</label><input id="admin-email" type="email" autocomplete="off" required></div>
<div><label for="admin-proof" id="admin-proof-label">Your password</label><input id="admin-proof" type="password" autocomplete="current-password" required></div></div>
<p class="actions"><button type="submit" value="ADMIN">Make admin</button> <button type="submit" value="USER" class="secondary">Remove admin</button></p></form>
<p id="admin-result" role="status"></p>
<p class="muted">They need an account with a verified email first. Admins can see these pages, open users' accounts and switch agents; only superadmins can add or remove admins. Superadmins are added and removed on the server: <code>pnpm admin users role</code>.</p></section>`);
}

export function renderAdminAuditPage(): { html: string; nonce: string } {
  return adminPage('/admin/audit', 'Audit log', 'What admins changed, newest first. The last 500 entries.', listMarkup({ caption: 'Administrator actions', searchLabel: 'Search the log', filterLabel: 'Period',
    filters: [['ALL', 'Any time'], ['DAY', 'Last 24 hours'], ['WEEK', 'Last 7 days']], columns: ['Action', 'Details', 'Who', 'Account', 'When'],
    first: '<p>No admin actions yet.</p>' }));
}

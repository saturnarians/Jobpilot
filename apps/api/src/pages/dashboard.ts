/** Overview page (/dashboard): setup steps left, paste a job link, four key numbers, what needs you, and shortcuts. */
import { clientScript, icon, page } from './layout.ts';
import { frame } from './list.ts';

const script = clientScript('app.client.ts') + clientScript('dashboard.client.ts');

const kpi = (id: string, label: string, href: string) =>
  `<a class="kpi" href="${href}"><span class="kpi-label">${label}</span><strong id="${id}"></strong><span id="${id}-note" class="muted"></span></a>`;

const shortcut = (href: string, title: string, detail: string, path: string) =>
  `<li><a href="${href}"><span class="round-icon">${icon(path)}</span><span><strong>${title}</strong><span class="muted">${detail}</span></span></a></li>`;

export function renderDashboardPage(): { html: string; nonce: string } {
  return page(frame('Overview', 'What needs you, and how your search is going.', `<section id="setup-bar" hidden aria-labelledby="setup-title"><div class="split"><div><h2 id="setup-title"></h2><progress id="setup-progress" max="3" aria-labelledby="setup-title"></progress><p id="setup-steps" class="chips"></p></div>
<p class="actions"><a id="setup-next" class="button" href="/welcome">Continue setup</a> <button id="setup-hide" type="button" class="link">Hide</button></p></div></section>
<section id="hero" aria-labelledby="hero-title"><h2 id="hero-title">Welcome back</h2><p>Paste a job link to see how well it fits you and prepare your application.</p>
<form action="/launch" method="get" class="paste"><label for="job-link" class="visually-hidden">Job link</label><input id="job-link" name="url" type="url" inputmode="url" maxlength="2048" placeholder="https://company.com/careers/job" required><button type="submit">Analyse job</button></form>
<p><a href="/jobs?view=recommended">Or browse your matched jobs</a></p></section>
<div class="kpis">
${kpi('kpi-fills', 'Forms needing you', '/form-fills?status=needs')}
${kpi('kpi-ready', 'Ready to review', '/queue?status=READY')}
${kpi('kpi-new', 'New matches', '/queue?status=QUEUED')}
${kpi('kpi-started', 'Applications started', '/applications')}
</div>
<section id="coach" hidden aria-labelledby="coach-title"><h2 id="coach-title">No matches this week</h2><p id="coach-message"></p>
<p class="muted">Nothing changes unless you press Apply. You can change it back on the jobs page.</p>
<p class="actions"><button id="coach-accept" type="button">Apply</button> <button id="coach-dismiss" type="button" class="secondary">No thanks</button> <span id="coach-note" role="status" class="muted"></span></p></section>
<section id="actions" aria-labelledby="actions-title"><h2 id="actions-title">Needs you</h2><ol id="action-list" class="action-list"></ol>
<p id="no-actions" class="empty" hidden>Nothing needs you right now. <a href="/jobs">Find more jobs</a></p>
<p id="more-actions" hidden><a href="/form-fills?status=needs">See every form that needs you</a></p></section>
<h2 class="group-title">What would you like to do?</h2><ul class="shortcuts">
${shortcut('/jobs?view=recommended', 'Matched jobs', 'Jobs scored against your resume', 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l5 5')}
${shortcut('/automation', 'Automation', 'Choose how much JobPilot does', 'M13 3 5 14h6l-1 7 8-11h-6z')}
${shortcut('/resume', 'Resume', 'Keep your details up to date', 'M5 3h10l4 4v14H5zM9 11h6M9 15h6')}</ul>`, 'cards'), script, 'Overview', '/dashboard');
}

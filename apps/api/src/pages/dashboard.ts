/** Overview page (/dashboard): setup steps left, paste a job link, four key numbers, what needs you, the CV score, deadlines closing soon, and shortcuts. */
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
<section id="cv-card" hidden aria-labelledby="cv-card-title"><div class="split"><div><h2 id="cv-card-title">Your CV score</h2>
<p class="cv-card-score"><strong id="cv-card-total"></strong><span class="muted">/100</span> <span id="cv-card-level" class="chip"></span></p>
<meter id="cv-card-meter" min="0" max="100" low="60" high="80" optimum="100" aria-labelledby="cv-card-title"></meter></div>
<p class="actions"><a class="button" href="/resume/check">Open CV check</a></p></div>
<h3 id="cv-card-fixes-title">Biggest gains</h3><ol id="cv-card-fixes" class="action-list" aria-labelledby="cv-card-fixes-title"></ol>
<p id="cv-card-none" class="empty" hidden>Nothing to fix. Check your CV against a job you like on the <a href="/jobs?view=recommended">jobs page</a>.</p></section>
<section id="closing-card" hidden aria-labelledby="closing-card-title"><div class="split"><h2 id="closing-card-title">Closing soon</h2>
<p class="actions"><a class="button secondary" href="/opportunities">All opportunities</a></p></div>
<p id="closing-card-intro" class="muted"></p><ol id="closing-card-list" class="action-list" aria-labelledby="closing-card-title"></ol></section>
<h2 class="group-title">What would you like to do?</h2><ul class="shortcuts">
${shortcut('/jobs?view=recommended', 'Matched jobs', 'Jobs scored against your resume', 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l5 5')}
${shortcut('/automation', 'Automation', 'Choose how much JobPilot does', 'M13 3 5 14h6l-1 7 8-11h-6z')}
${shortcut('/resume', 'Resume', 'Keep your details up to date', 'M5 3h10l4 4v14H5zM9 11h6M9 15h6')}
${shortcut('/resume/check', 'CV check', 'Score your CV and see what an ATS reads', 'M9 12l2 2 4-4M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6z')}</ul>`, 'cards'), script, 'Overview', '/dashboard');
}

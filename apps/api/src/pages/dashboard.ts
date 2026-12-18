/** Overview page (/dashboard): four key numbers, what needs you, and the match coach's suggestion. */
import { clientScript, page } from './layout.ts';
import { frame } from './list.ts';

const script = clientScript('app.client.ts') + clientScript('dashboard.client.ts');

const kpi = (id: string, label: string, href: string) =>
  `<a class="kpi" href="${href}"><span class="kpi-label">${label}</span><strong id="${id}"></strong><span id="${id}-note" class="muted"></span></a>`;

export function renderDashboardPage(): { html: string; nonce: string } {
  return page(frame('Overview', 'What needs you, and how your search is going.', `<div class="kpis">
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
<p id="more-actions" hidden><a href="/form-fills?status=needs">See every form that needs you</a></p></section>`, 'cards'), script, 'Overview', '/dashboard');
}

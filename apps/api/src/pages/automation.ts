/** Automation page (/automation): whether JobPilot submits, and the agents that work in the background. */
import { clientScript, page } from './layout.ts';
import { frame } from './list.ts';

const script = clientScript('app.client.ts') + clientScript('automation.client.ts');

export function renderAutomationPage(): { html: string; nonce: string } {
  return page(frame('Automation', 'What JobPilot does for you. It never has more access than you do.', `<section id="mode-card" class="split" aria-labelledby="mode-title">
<div><h2 id="mode-title">Submitting applications</h2><p><strong id="mode-name"></strong></p><p id="mode-detail" class="muted"></p></div><a class="button quiet" href="/account#mode">Change</a></section>
<section id="agents" aria-labelledby="agents-title"><h2 id="agents-title">Your agents</h2><p id="agent-note" role="status" class="muted"></p><ul id="agent-list" class="agent-list"></ul></section>`, 'cards'), script, 'Automation', '/automation');
}

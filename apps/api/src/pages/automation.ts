/** Automation pages: whether JobPilot submits (/automation), and the agents that work in the background (/automation/agents). */
import { clientScript, page } from './layout.ts';
import { frame, subnav } from './list.ts';

const shared = clientScript('app.client.ts');
const modeScript = shared + clientScript('automation.client.ts');
const agentsScript = shared + clientScript('agents.client.ts');
const tabs = (current: string) => subnav('Automation', [['/automation', 'Submitting'], ['/automation/agents', 'Agents']], current);

export function renderAutomationPage(): { html: string; nonce: string } {
  return page(tabs('/automation') + frame('Submitting', 'Choose whether JobPilot may submit applications for you.', `<section id="mode"><h2 id="mode-title">How much should JobPilot do?</h2>
<fieldset id="mode-choices" class="choices"><legend class="visually-hidden">How much should JobPilot do?</legend>
<label class="choice"><input type="radio" name="mode" value="MANUAL"><span><strong>I submit everything myself</strong><span class="muted">JobPilot finds jobs, drafts and fills forms. It never presses Submit.</span></span></label>
<label class="choice"><input type="radio" name="mode" value="APPROVAL_REQUIRED"><span><strong>Ask me before submitting</strong><span class="muted">JobPilot fills the form and shows it to you. It submits only after you check that form and press Submit.</span></span></label>
<label class="choice"><input type="radio" name="mode" value="AUTONOMOUS"><span><strong>Let me skip the review</strong><span class="muted">On supported sites, each job gets a box you can tick to fill and submit in one go, without showing you the form first. Jobs you do not tick still wait for you.</span></span></label></fieldset>
<p id="mode-note" class="muted"></p>
<button id="mode-save" type="button">Save choice</button> <span id="mode-result" role="status"></span></section>`), modeScript, 'Automation', '/automation');
}

export function renderAgentsPage(): { html: string; nonce: string } {
  return page(tabs('/automation/agents') + frame('Agents', 'They work for you in the background, and never have more access than you do.', `<section id="agents" aria-labelledby="agents-title"><h2 id="agents-title" class="visually-hidden">Your agents</h2><p id="agent-note" role="status" class="muted"></p><ul id="agent-list" class="agent-list"></ul></section>`), agentsScript, 'Agents', '/automation');
}

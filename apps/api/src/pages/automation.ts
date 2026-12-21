/** Automation pages: what forms are filled with, the minimum fit score and who submits (/automation), and the agents that work in the background (/automation/agents). */
import { clientScript, page } from './layout.ts';
import { frame, subnav } from './list.ts';

const shared = clientScript('app.client.ts');
const modeScript = shared + clientScript('automation.client.ts');
const agentsScript = shared + clientScript('agents.client.ts');
const tabs = (current: string) => subnav('Automation', [['/automation', 'Setup'], ['/automation/agents', 'Agents']], current);

/** One folded group of answers. automation.client.ts fills in the state and saves each box when it changes. */
const fold = (id: string, title: string, content: string) => `<details id="${id}" class="fold"><summary><span class="tick" aria-hidden="true"></span><span class="fold-title">${title}</span> <span class="state muted"></span></summary>
<div class="form-grid">${content}</div><p class="muted" role="status"></p></details>`;
const box = (id: string, label: string, attributes = '') => `<div><label for="${id}">${label}</label><input id="${id}" maxlength="200" ${attributes}></div>`;
const yesNo = (id: string, label: string) => `<div><label for="${id}">${label}</label><select id="${id}"><option value="">Ask me each time</option><option>Yes</option><option>No</option></select></div>`;

export function renderAutomationPage(): { html: string; nonce: string } {
  return page(tabs('/automation') + frame('Automation', 'Check what JobPilot fills in for you, then choose how far it may go.', `<section id="answers" aria-labelledby="answers-title"><h2 id="answers-title">What JobPilot fills in</h2>
<p class="muted">Changes save automatically, and update your resume.</p>
${fold('personal', 'Personal details', box('p-name', 'Full name', 'autocomplete="name"') + box('p-email', 'Email', 'type="email" autocomplete="email"') + box('p-phone', 'Phone', 'type="tel" autocomplete="tel" maxlength="40"'))}
${fold('address', 'Address', box('p-address', 'Street address', 'autocomplete="street-address"') + box('p-city', 'City', 'autocomplete="address-level2"') + box('p-region', 'State or region', 'autocomplete="address-level1"')
    + box('p-postalCode', 'Postal code', 'autocomplete="postal-code"') + box('p-countryCode', 'Country code', 'autocomplete="country" placeholder="NG" pattern="[A-Za-z]{2}" title="Two letters, for example NG"'))}
${fold('work', 'Work authorization', `<p id="work-note" class="muted wide">These answer the same question on every form, in every country. Leave one on “Ask me each time” if it depends on the job.</p>`
    + yesNo('a-WORK_AUTHORIZATION', 'Are you legally authorized to work where you apply?') + yesNo('a-VISA_SPONSORSHIP', 'Will you need visa sponsorship?') + yesNo('a-RELOCATION', 'Are you willing to relocate?')
    + box('a-NOTICE_PERIOD', 'Notice period', 'placeholder="e.g. 1 month"') + box('a-SALARY', 'Expected salary', 'placeholder="e.g. 60000 USD a year"'))}
${fold('links', 'Links', box('p-linkedin', 'LinkedIn URL', 'type="url"') + box('p-github', 'GitHub URL', 'type="url"') + box('p-url', 'Website', 'type="url"'))}</section>
<section aria-labelledby="score-title"><h2 id="score-title">Which jobs</h2><div class="setting"><div><label for="min-score">Minimum fit score</label><p id="score-note" class="muted"></p></div>
<div class="slider"><input id="min-score" type="range" min="1" max="10" step="1" aria-describedby="score-note"><output id="score-value" for="min-score" class="chip"></output></div></div><p id="score-result" class="muted" role="status"></p>
<p class="muted">Preparing and filling jobs without being asked is switched on for each <a href="/jobs?view=searches">saved search</a>.</p></section>
<section id="mode"><h2 id="mode-title">How much should JobPilot do?</h2>
<fieldset id="mode-choices" class="choices"><legend class="visually-hidden">How much should JobPilot do?</legend>
<label class="choice"><input type="radio" name="mode" value="MANUAL"><span><strong>I submit everything myself</strong><span class="muted">JobPilot finds jobs, drafts and fills forms. It never presses Submit.</span></span></label>
<label class="choice"><input type="radio" name="mode" value="APPROVAL_REQUIRED"><span><strong>Ask me before submitting</strong><span class="muted">JobPilot fills the form and shows it to you. It submits only after you check that form and press Submit.</span></span></label>
<label class="choice"><input type="radio" name="mode" value="AUTONOMOUS"><span><strong>Let JobPilot submit for me</strong><span class="muted">On supported sites, JobPilot fills and submits matching jobs without showing you the form first, for searches with “Also submit” on, up to the daily limit. You can also tick a box on any job to fill and submit it in one go. Forms that need your input still wait for you.</span></span></label></fieldset>
<p id="mode-note" class="muted"></p>
<button id="mode-save" type="button">Save choice</button> <span id="mode-result" role="status"></span></section>
<section aria-labelledby="digest-title"><h2 id="digest-title">Email</h2>
<label class="check"><input id="digest" type="checkbox"> Email me once a day when new matches or filled forms are waiting</label><p id="digest-note" class="muted" role="status"></p></section>`), modeScript, 'Automation', '/automation');
}

export function renderAgentsPage(): { html: string; nonce: string } {
  return page(tabs('/automation/agents') + frame('Agents', 'They work for you in the background, and never have more access than you do.', `<section id="agents" aria-labelledby="agents-title"><h2 id="agents-title" class="visually-hidden">Your agents</h2><p id="agent-note" role="status" class="muted"></p><ul id="agent-list" class="agent-list"></ul></section>`), agentsScript, 'Agents', '/automation');
}

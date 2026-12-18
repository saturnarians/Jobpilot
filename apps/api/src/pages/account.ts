/** Account pages: plan and billing (/account), own AI key, Telegram and access tokens, and the person's data. */
import { clientScript, page } from './layout.ts';
import { frame, subnav } from './list.ts';

const shared = clientScript('app.client.ts');
const SCRIPTS = { plan: 'account-plan', ai: 'account-ai', connections: 'account-connections', data: 'account-data' } as const;
const SCRIPT = Object.fromEntries(Object.entries(SCRIPTS).map(([key, file]) => [key, shared + clientScript(`${file}.client.ts`)])) as Record<keyof typeof SCRIPTS, string>;
const TABS = [['/account', 'Plan'], ['/account/ai', 'AI key'], ['/account/connections', 'Connections'], ['/account/data', 'Your data']] as const;

function accountPage(path: typeof TABS[number][0], title: string, intro: string, content: string, script: string): { html: string; nonce: string } {
  return page(subnav('Account', TABS, path) + frame(title, intro, content), script, title, '/account');
}

export function renderAccountPage(): { html: string; nonce: string } {
  return accountPage('/account', 'Plan and billing', 'What you use this month, and your subscription.', `<section aria-labelledby="plan-title"><h2 id="plan-title">Your plan</h2><dl id="plan"></dl>
<p class="actions"><button id="upgrade" type="button" hidden>Upgrade to Pro</button> <button id="cancel" type="button" class="secondary" hidden>Cancel renewal</button></p>
<p id="plan-note" role="status"></p>
<p class="muted">Payments are handled on Paystack's secure page. JobPilot never sees your card.</p></section>`, SCRIPT.plan);
}

export function renderAccountAiPage(): { html: string; nonce: string } {
  return accountPage('/account/ai', 'Your own AI key', 'Optional. Use your own AI provider account for JobPilot’s AI work.', `<section id="own-ai-off" hidden><p class="empty">Own AI keys are not available on this server. JobPilot uses its own AI model for you.</p></section>
<section id="own-ai" aria-labelledby="own-ai-title"><h2 id="own-ai-title">Provider and key</h2><p id="own-ai-state"></p>
<details><summary>What changes with your own key</summary><p class="muted">It covers fit scores, drafts, screening answers, form filling (including finding the next button on a form), outreach and search chat, in the web app, the Chrome extension and Telegram. Your provider bills you directly, and JobPilot's shared daily AI limit no longer applies to you, only a safety cap of <span id="own-ai-cap"></span> calls a day. The key is encrypted, never shown again, and only its last four characters are kept readable. JobPilot tests the key before saving it.</p></details>
<label for="own-ai-provider">Provider</label><select id="own-ai-provider"></select>
<p class="muted"><a id="own-ai-keylink" target="_blank" rel="noopener noreferrer" hidden>Get a key from this provider</a></p>
<label for="own-ai-model">Model</label><input id="own-ai-model" maxlength="200" autocomplete="off" spellcheck="false">
<label for="own-ai-key">API key</label><input id="own-ai-key" type="password" maxlength="400" autocomplete="off" spellcheck="false">
<label class="check"><input type="checkbox" id="own-ai-accept"> I agree that my profile facts, CV details and the details of the jobs and application forms JobPilot works on for me are sent to this provider under my own account and its terms.</label>
<p class="actions"><button id="own-ai-save" type="button">Test and save</button> <button id="own-ai-remove" type="button" class="secondary" hidden>Remove my key</button></p>
<p id="own-ai-note" role="status"></p></section>`, SCRIPT.ai);
}

export function renderAccountConnectionsPage(): { html: string; nonce: string } {
  return accountPage('/account/connections', 'Connections', 'Telegram, AI assistants and scripts that work with your account.', `<section id="telegram" hidden aria-labelledby="telegram-title"><h2 id="telegram-title">Telegram</h2>
<p class="muted">Send job links to the JobPilot bot on Telegram. JobPilot fills each form and sends it back for review; nothing is submitted until you tap Submit. Reviews can include a screenshot of the filled form, which shows your details to Telegram.</p>
<p id="telegram-state"></p>
<p class="actions"><button id="telegram-link" type="button">Link Telegram</button> <button id="telegram-unlink" type="button" class="secondary" hidden>Unlink Telegram</button></p>
<p id="telegram-note" role="status"></p>
<div id="telegram-code" hidden><p>Open <a id="telegram-deeplink" target="_blank" rel="noopener noreferrer">the bot</a>, or send this to the bot within 10 minutes:</p><p><code id="telegram-command"></code></p></div></section>
<section id="tokens" aria-labelledby="tokens-title"><h2 id="tokens-title">Access tokens</h2>
<p class="muted">For AI assistants (MCP) and your own scripts. A token can search jobs and send job links. It can never submit an application: you do that here or in Telegram. It cannot see your profile, account or billing. It is shown once. Revoke it if it may have leaked.</p>
<ul id="token-list" class="agent-list"></ul><p id="token-empty" class="empty" hidden>No tokens yet.</p>
<details id="token-form"><summary>Create a token</summary>
<label for="token-name">Token name</label><input id="token-name" maxlength="60" placeholder="Claude Desktop on my laptop" autocomplete="off">
<fieldset><legend>Allowed to</legend>
<label class="check"><input type="checkbox" id="scope-jobs" checked> Search jobs</label>
<label class="check"><input type="checkbox" id="scope-read" checked> See my applications</label>
<label class="check"><input type="checkbox" id="scope-write" checked> Send job links</label></fieldset>
<button id="token-create" type="button">Create token</button></details>
<p id="token-note" role="status"></p>
<div id="token-new" hidden><p>Copy it now; it will not be shown again:</p><p><code id="token-value"></code></p></div></section>`, SCRIPT.connections);
}

export function renderAccountDataPage(): { html: string; nonce: string } {
  return accountPage('/account/data', 'Your data', 'Download it, see who opened your account, or delete everything.', `<section aria-labelledby="export-title"><h2 id="export-title">Download</h2>
<p class="muted">Everything JobPilot holds about you: account, resume, facts, CVs, drafts, saved answers and application history. Logins for job sites are not included because JobPilot never stores them.</p>
<a class="button quiet" href="/api/v1/account/export" download>Download my data (JSON)</a></section>
<section aria-labelledby="visits-title"><h2 id="visits-title">Support access</h2><p class="muted">A JobPilot admin can open your account to help you, for up to 30 minutes and with a reason. Every time is listed here.</p><ul id="visits"></ul></section>
<section aria-labelledby="delete-title"><h2 id="delete-title">Delete account</h2><p class="muted">This permanently deletes your account, resume, CVs, drafts, answers and history, and stops any subscription. It cannot be undone.</p>
<details><summary>Delete my account</summary>
<label for="delete-password">Password (if you sign in with Google: your account email)</label><input id="delete-password" type="password" autocomplete="current-password">
<label for="delete-confirm">Type DELETE MY ACCOUNT</label><input id="delete-confirm" autocomplete="off">
<button id="delete" type="button">Delete my account permanently</button> <p id="delete-note" role="status"></p></details></section>`, SCRIPT.data);
}

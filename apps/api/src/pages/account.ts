/** Account page: plan and usage, billing, Telegram, access tokens, data export and account deletion. */
import { page } from './layout.ts';

/** Account page: plan and usage, upgrade or cancel through Paystack, data export and account deletion. */
export function renderAccountPage(): { html: string; nonce: string } {
  const body = `<div class="eyebrow">JobPilot · Account</div><h1>Account, billing and your data</h1>
<div id="status" role="status" aria-live="polite">Loading…</div>
<section id="billing" hidden><h2>Plan</h2><dl id="plan"></dl>
<button id="upgrade" type="button" hidden>Upgrade to Pro</button> <button id="cancel" type="button" hidden>Cancel renewal</button>
<p class="muted">Payments are handled on Paystack's secure page. JobPilot never sees your card.</p></section>
<section id="telegram" hidden><h2>Telegram</h2>
<p class="muted">Send job links to the JobPilot bot on Telegram. JobPilot fills each form and sends it back for review; nothing is submitted until you tap Submit. Reviews can include a screenshot of the filled form, which shows your details to Telegram.</p>
<p id="telegram-state"></p>
<button id="telegram-link" type="button">Link Telegram</button> <button id="telegram-unlink" type="button" hidden>Unlink Telegram</button>
<div id="telegram-code" hidden><p>Open <a id="telegram-deeplink" target="_blank" rel="noopener noreferrer">the bot</a>, or send this to the bot within 10 minutes:</p><p><code id="telegram-command"></code></p></div></section>
<section id="tokens" hidden><h2>Access tokens</h2>
<p class="muted">For AI assistants (MCP) and your own scripts. A token can search jobs and send job links. It can never submit an application: you do that here or in Telegram. It cannot see your profile, account or billing. It is shown once. Revoke it if it may have leaked.</p>
<ul id="token-list"></ul>
<label for="token-name">Token name</label><input id="token-name" maxlength="60" placeholder="Claude Desktop on my laptop" autocomplete="off">
<fieldset><legend>Allowed to</legend>
<label><input type="checkbox" id="scope-jobs" checked> Search jobs</label>
<label><input type="checkbox" id="scope-read" checked> See my applications</label>
<label><input type="checkbox" id="scope-write" checked> Send job links</label></fieldset>
<button id="token-create" type="button">Create token</button>
<div id="token-new" hidden><p>Copy it now; it will not be shown again:</p><p><code id="token-value"></code></p></div></section>
<section id="decision" hidden><h2>Decision model</h2>
<p class="muted">Optional. When a form has no obvious Next button, an AI service of your choice picks one from a list JobPilot has already checked. It can never pick a submit button. The service receives the button texts, the page heading and the form's questions, never your answers. You pay the service directly; JobPilot asks at most 50 times a day.</p>
<p id="decision-state"></p>
<div id="decision-form"><label for="decision-service">Service</label><select id="decision-service"></select>
<label for="decision-key">Your key for that service</label><input id="decision-key" type="password" autocomplete="off" spellcheck="false">
<label for="decision-model">Model (optional)</label><input id="decision-model" maxlength="100" autocomplete="off" spellcheck="false">
<button id="decision-save" type="button">Test and save</button> <button id="decision-remove" type="button" hidden>Remove key</button></div>
<p id="decision-result" role="status" aria-live="polite"></p></section>
<section id="data" hidden><h2>Your data</h2>
<p class="muted">Download everything JobPilot holds about you: account, resume, facts, CVs, drafts, saved answers and application history. Logins for job sites are not included because JobPilot never stores them.</p>
<a class="button" href="/api/v1/account/export" download>Download my data (JSON)</a>
<h3>Support access</h3><p class="muted">A JobPilot admin can open your account to help you, for up to 30 minutes and with a reason. Every time is listed here.</p><ul id="visits"></ul>
<h3>Delete account</h3><p class="muted">This permanently deletes your account, resume, CVs, drafts, answers and history, and stops any subscription. It cannot be undone.</p>
<label for="delete-password">Password (if you sign in with Google: your account email)</label><input id="delete-password" type="password" autocomplete="current-password">
<label for="delete-confirm">Type DELETE MY ACCOUNT</label><input id="delete-confirm" autocomplete="off">
<button id="delete" type="button">Delete my account permanently</button></section>
<p><a href="/dashboard">Dashboard</a> · <a href="/resume">Resume</a> · <a href="/launch">Analyse a job</a></p>`;
  const script = `const statusNode=document.getElementById('status');
function el(tag,text,attributes){const node=document.createElement(tag);if(text)node.textContent=text;for(const name in (attributes||{}))node.setAttribute(name,attributes[name]);return node;}
async function api(path,options){const response=await fetch(path,Object.assign({headers:{'content-type':'application/json'}},options||{}));const result=await response.json().catch(()=>({}));if(!response.ok){const error=new Error(result.error?.message||'Request failed.');error.status=response.status;throw error;}return result.data;}
async function load(){try{const info=await api('/api/v1/billing');const plan=document.getElementById('plan');plan.replaceChildren();const limit=(value)=>value===null?'Unlimited':String(value);
for(const [label,value] of [['Plan',info.plan==='SELF_HOSTED'?'Self-hosted (no limits)':info.plan],['Status',info.status],['Renews or ends',info.currentPeriodEnd?new Date(info.currentPeriodEnd).toLocaleDateString():'—'],['Form rehearsals this month',info.usage.rehearsals+' of '+limit(info.limits.rehearsalsPerMonth)],['Drafts this month',info.usage.drafts+' of '+limit(info.limits.draftsPerMonth)]])plan.append(el('dt',label),el('dd',value));
document.getElementById('upgrade').hidden=!(info.billingEnabled&&info.plan==='FREE');document.getElementById('cancel').hidden=!info.canCancel;document.getElementById('billing').hidden=false;document.getElementById('data').hidden=false;
statusNode.textContent=new URLSearchParams(location.search).get('billing')==='returned'?'Thanks. Your plan updates as soon as Paystack confirms the payment.':'';}catch(error){if(error.status===401){location.replace('/login');return;}statusNode.textContent=error.message;}}
async function loadVisits(){const list=document.getElementById('visits');try{const visits=await api('/api/v1/account/support-access');
list.replaceChildren(...(visits.length?visits.map((visit)=>el('li',new Date(visit.startedAt).toLocaleString()+' to '+new Date(visit.endedAt).toLocaleTimeString()+': '+visit.reason)):[el('li','No one has opened your account.')]));}catch{list.replaceChildren(el('li','Could not load this list.'));}}
async function loadTelegram(){try{const info=await api('/api/v1/telegram');const section=document.getElementById('telegram');section.hidden=!info.available&&!info.linked;
document.getElementById('telegram-state').textContent=info.linked?'Linked since '+new Date(info.linkedAt).toLocaleDateString()+'. Screenshots '+(info.sendScreenshots?'on':'off')+' (change with /screenshots in the chat).':'Not linked.';
document.getElementById('telegram-link').hidden=!info.available;document.getElementById('telegram-link').textContent=info.linked?'Link a different chat':'Link Telegram';document.getElementById('telegram-unlink').hidden=!info.linked;}catch(error){}}
document.getElementById('telegram-link').addEventListener('click',async()=>{try{const data=await api('/api/v1/telegram/link-code',{method:'POST',body:'{}'});document.getElementById('telegram-command').textContent='/link '+data.code;
const link=document.getElementById('telegram-deeplink');if(data.deepLink){link.href=data.deepLink;link.hidden=false;}else{link.removeAttribute('href');link.hidden=true;}document.getElementById('telegram-code').hidden=false;}catch(error){statusNode.textContent=error.message;}});
document.getElementById('telegram-unlink').addEventListener('click',async()=>{try{await api('/api/v1/telegram/link',{method:'DELETE'});statusNode.textContent='Telegram unlinked.';await loadTelegram();}catch(error){statusNode.textContent=error.message;}});
async function loadTokens(){try{const tokens=await api('/api/v1/api-tokens');const list=document.getElementById('token-list');list.replaceChildren();
for(const token of tokens){const item=el('li',token.name+' · '+token.scopes.join(', ')+' · '+(token.revokedAt?'revoked':'expires '+new Date(token.expiresAt).toLocaleDateString())+(token.lastUsedAt?' · last used '+new Date(token.lastUsedAt).toLocaleDateString():''));
if(!token.revokedAt){const button=el('button','Revoke',{type:'button'});button.addEventListener('click',async()=>{try{await api('/api/v1/api-tokens/'+token.id,{method:'DELETE'});await loadTokens();}catch(error){statusNode.textContent=error.message;}});item.append(' ',button);}list.append(item);}
document.getElementById('tokens').hidden=false;}catch(error){}}
document.getElementById('token-create').addEventListener('click',async()=>{const scopes=[['scope-jobs','jobs:read'],['scope-read','applications:read'],['scope-write','applications:write']].filter(([id])=>document.getElementById(id).checked).map(([,scope])=>scope);
try{const data=await api('/api/v1/api-tokens',{method:'POST',body:JSON.stringify({name:document.getElementById('token-name').value,scopes})});document.getElementById('token-value').textContent=data.token;document.getElementById('token-new').hidden=false;document.getElementById('token-name').value='';await loadTokens();}catch(error){statusNode.textContent=error.message;}});
function showDecision(info){const saved=info.saved;const select=document.getElementById('decision-service');select.replaceChildren(...info.services.map((service)=>el('option',service.name,{value:service.id})));if(saved)select.value=saved.service;
const hint=()=>{document.getElementById('decision-model').placeholder=info.services.find((service)=>service.id===select.value).defaultModel;};select.onchange=hint;hint();
const name=saved&&info.services.find((service)=>service.id===saved.service)?.name;
document.getElementById('decision-state').textContent=!info.available?'Not available: the operator has not set up encryption for stored keys.':!saved?'No key. JobPilot uses its fixed rules only.':saved.readable?'Using '+name+', model '+saved.model+', key ending '+saved.last4+'.':'The saved key can no longer be read. Add it again.';
document.getElementById('decision-form').hidden=!info.available;document.getElementById('decision-remove').hidden=!saved;document.getElementById('decision').hidden=false;}
async function loadDecision(){try{showDecision(await api('/api/v1/decision-model'));}catch(error){}}
document.getElementById('decision-save').addEventListener('click',async()=>{const result=document.getElementById('decision-result');const button=document.getElementById('decision-save');const key=document.getElementById('decision-key');button.disabled=true;result.textContent='Testing your key…';
try{showDecision(await api('/api/v1/decision-model',{method:'PUT',body:JSON.stringify({service:document.getElementById('decision-service').value,key:key.value,model:document.getElementById('decision-model').value})}));key.value='';result.textContent='The key works and is saved.';}catch(error){result.textContent=error.message;}button.disabled=false;});
document.getElementById('decision-remove').addEventListener('click',async()=>{const result=document.getElementById('decision-result');try{showDecision(await api('/api/v1/decision-model',{method:'DELETE'}));result.textContent='Key removed.';}catch(error){result.textContent=error.message;}});
document.getElementById('upgrade').addEventListener('click',async()=>{statusNode.textContent='Opening Paystack…';try{const data=await api('/api/v1/billing/checkout',{method:'POST',body:'{}'});const target=new URL(data.authorizationUrl);if(target.protocol!=='https:'||!/(^|\\.)paystack\\.(com|co)$/.test(target.hostname))throw new Error('Unexpected checkout address.');location.assign(target.toString());}catch(error){statusNode.textContent=error.message;}});
document.getElementById('cancel').addEventListener('click',async()=>{if(!confirm('Stop renewing Pro? You keep Pro until the end of the paid period.'))return;try{await api('/api/v1/billing/cancel',{method:'POST',body:'{}'});statusNode.textContent='Renewal stopped.';await load();}catch(error){statusNode.textContent=error.message;}});
document.getElementById('delete').addEventListener('click',async()=>{const password=document.getElementById('delete-password').value;const confirmText=document.getElementById('delete-confirm').value.trim();if(confirmText!=='DELETE MY ACCOUNT'){statusNode.textContent='Type DELETE MY ACCOUNT to confirm.';return;}try{await api('/api/v1/account/delete',{method:'POST',body:JSON.stringify({password,confirm:confirmText})});location.assign('/login');}catch(error){statusNode.textContent=error.message;}});
load();loadVisits();loadTelegram();loadTokens();loadDecision();`;
  return page(body, script);
}

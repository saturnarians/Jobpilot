/** Account page: how much JobPilot does, plan and usage, billing, own AI key, Telegram, access tokens, data export and account deletion. */
import { page } from './layout.ts';

/** Account page: plan and usage, upgrade or cancel through Paystack, data export and account deletion. */
export function renderAccountPage(): { html: string; nonce: string } {
  const body = `<div class="eyebrow">JobPilot · Account</div><h1>Account, billing and your data</h1>
<div id="status" role="status" aria-live="polite">Loading…</div>
<section id="mode" hidden><h2>How much should JobPilot do?</h2>
<fieldset id="mode-choices" class="choices"><legend class="visually-hidden">How much should JobPilot do?</legend>
<label class="choice"><input type="radio" name="mode" value="MANUAL"><span><strong>I submit everything myself</strong><span class="muted">JobPilot finds jobs, drafts and fills forms. It never presses Submit.</span></span></label>
<label class="choice"><input type="radio" name="mode" value="APPROVAL_REQUIRED"><span><strong>Ask me before submitting</strong><span class="muted">JobPilot fills the form and shows it to you. It submits only after you check that form and press Submit.</span></span></label>
<label class="choice"><input type="radio" name="mode" value="AUTONOMOUS"><span><strong>Let me skip the review</strong><span class="muted">On supported sites, each job gets a box you can tick to fill and submit in one go, without showing you the form first. Jobs you do not tick still wait for you.</span></span></label></fieldset>
<p id="mode-note" class="muted"></p>
<button id="mode-save" type="button">Save choice</button> <span id="mode-result" role="status"></span></section>
<section id="billing" hidden><h2>Plan</h2><dl id="plan"></dl>
<button id="upgrade" type="button" hidden>Upgrade to Pro</button> <button id="cancel" type="button" hidden>Cancel renewal</button>
<p class="muted">Payments are handled on Paystack's secure page. JobPilot never sees your card.</p></section>
<section id="own-ai" hidden><h2>Your own AI key</h2>
<p class="muted">Use your own AI provider account for JobPilot's AI work: fit scores, drafts, screening answers, form filling (including finding the next button on a form), outreach and search chat, in the web app, the Chrome extension and Telegram. Your provider bills you directly, and JobPilot's shared daily AI limit no longer applies to you, only a safety cap of <span id="own-ai-cap"></span> calls a day. The key is encrypted, never shown again, and only its last four characters are kept readable. JobPilot tests the key before saving it.</p>
<p id="own-ai-state" role="status"></p>
<label for="own-ai-provider">Provider</label><select id="own-ai-provider"></select>
<p class="muted"><a id="own-ai-keylink" target="_blank" rel="noopener noreferrer" hidden>Get a key from this provider</a></p>
<label for="own-ai-model">Model</label><input id="own-ai-model" maxlength="200" autocomplete="off" spellcheck="false">
<label for="own-ai-key">API key</label><input id="own-ai-key" type="password" maxlength="400" autocomplete="off" spellcheck="false">
<label class="check"><input type="checkbox" id="own-ai-accept"> I agree that my profile facts, CV details and the details of the jobs and application forms JobPilot works on for me are sent to this provider under my own account and its terms.</label>
<button id="own-ai-save" type="button">Test and save</button> <button id="own-ai-remove" type="button" class="secondary" hidden>Remove my key</button></section>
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
<label class="check"><input type="checkbox" id="scope-jobs" checked> Search jobs</label>
<label class="check"><input type="checkbox" id="scope-read" checked> See my applications</label>
<label class="check"><input type="checkbox" id="scope-write" checked> Send job links</label></fieldset>
<button id="token-create" type="button">Create token</button>
<div id="token-new" hidden><p>Copy it now; it will not be shown again:</p><p><code id="token-value"></code></p></div></section>
<section id="data" hidden><h2>Your data</h2>
<p class="muted">Download everything JobPilot holds about you: account, resume, facts, CVs, drafts, saved answers and application history. Logins for job sites are not included because JobPilot never stores them.</p>
<a class="button" href="/api/v1/account/export" download>Download my data (JSON)</a>
<h3>Support access</h3><p class="muted">A JobPilot admin can open your account to help you, for up to 30 minutes and with a reason. Every time is listed here.</p><ul id="visits"></ul>
<h3>Delete account</h3><p class="muted">This permanently deletes your account, resume, CVs, drafts, answers and history, and stops any subscription. It cannot be undone.</p>
<label for="delete-password">Password (if you sign in with Google: your account email)</label><input id="delete-password" type="password" autocomplete="current-password">
<label for="delete-confirm">Type DELETE MY ACCOUNT</label><input id="delete-confirm" autocomplete="off">
<button id="delete" type="button">Delete my account permanently</button></section>`;
  const script = `const statusNode=document.getElementById('status');
function el(tag,text,attributes){const node=document.createElement(tag);if(text)node.textContent=text;for(const name in (attributes||{}))node.setAttribute(name,attributes[name]);return node;}
async function api(path,options){const response=await fetch(path,Object.assign({headers:{'content-type':'application/json'}},options||{}));const result=await response.json().catch(()=>({}));if(!response.ok){const error=new Error(result.error?.message||'Request failed.');error.status=response.status;throw error;}return result.data;}
async function load(){try{const info=await api('/api/v1/billing');const plan=document.getElementById('plan');plan.replaceChildren();const limit=(value)=>value===null?'Unlimited':String(value);
for(const [label,value] of [['Plan',info.plan==='SELF_HOSTED'?'Self-hosted (no limits)':info.plan],['Status',info.status],['Renews or ends',info.currentPeriodEnd?new Date(info.currentPeriodEnd).toLocaleDateString():'—'],['Form rehearsals this month',info.usage.rehearsals+' of '+limit(info.limits.rehearsalsPerMonth)],['Drafts this month',info.usage.drafts+' of '+limit(info.limits.draftsPerMonth)]])plan.append(el('dt',label),el('dd',value));
document.getElementById('upgrade').hidden=!(info.billingEnabled&&info.plan==='FREE');document.getElementById('cancel').hidden=!info.canCancel;document.getElementById('billing').hidden=false;document.getElementById('data').hidden=false;
statusNode.textContent=new URLSearchParams(location.search).get('billing')==='returned'?'Thanks. Your plan updates as soon as Paystack confirms the payment.':'';}catch(error){if(error.status===401){location.replace('/login');return;}statusNode.textContent=error.message;}}
const modeInputs=[...document.querySelectorAll('#mode input')];
async function loadMode(){try{const info=await api('/api/v1/autopilot');for(const input of modeInputs){input.checked=input.value===info.executionMode;input.disabled=input.value==='AUTONOMOUS'&&!info.submitAvailable&&!input.checked;}
document.getElementById('mode-note').textContent=info.submitAvailable?'JobPilot can submit on some sites only. Everywhere else you submit on the employer’s site.':'Submitting is turned off on this server, so for now you always submit on the employer’s site, whatever you choose here.';
document.getElementById('mode').hidden=false;if(location.hash==='#mode')document.getElementById('mode').scrollIntoView();}catch(error){if(error.status!==401)statusNode.textContent=error.message;}}
document.getElementById('mode-save').addEventListener('click',async()=>{const result=document.getElementById('mode-result');const button=document.getElementById('mode-save');const chosen=modeInputs.find((input)=>input.checked);if(!chosen)return;button.disabled=true;result.textContent='Saving…';
try{await api('/api/v1/execution-preference',{method:'PATCH',body:JSON.stringify({mode:chosen.value})});await loadMode();result.textContent='Saved.';}catch(error){await loadMode();result.textContent=error.message;}button.disabled=false;});
for(const input of modeInputs)input.addEventListener('change',()=>{document.getElementById('mode-result').textContent='Not saved yet.';});
async function loadAdminLink(){try{document.getElementById('admin-link').hidden=(await api('/api/v1/auth/me')).role==='USER';}catch{}}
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
let ownAiProviders=[];
function ownAiPick(){const provider=ownAiProviders.find((item)=>item.id===document.getElementById('own-ai-provider').value);const link=document.getElementById('own-ai-keylink');
document.getElementById('own-ai-model').placeholder=provider&&provider.exampleModel?'e.g. '+provider.exampleModel:'';if(provider&&provider.keyUrl){link.href=provider.keyUrl;link.hidden=false;}else{link.removeAttribute('href');link.hidden=true;}}
function renderOwnAi(info){const section=document.getElementById('own-ai');section.hidden=!info.available&&!info.key;if(section.hidden)return;
document.getElementById('own-ai-cap').textContent=String(info.dailyCalls);ownAiProviders=info.providers;const select=document.getElementById('own-ai-provider');const chosen=info.key?info.key.provider:select.value;
select.replaceChildren(...info.providers.map((item)=>el('option',item.label,{value:item.id})));if(chosen&&info.providers.some((item)=>item.id===chosen))select.value=chosen;
if(info.key&&!document.getElementById('own-ai-model').value)document.getElementById('own-ai-model').value=info.key.model;ownAiPick();
const state=document.getElementById('own-ai-state');const key=info.key;
state.textContent=!key?'Not set: JobPilot uses its own AI model for you, within your daily share.':key.status==='REJECTED'?key.providerLabel+' refused your key ending '+key.keyEnding+' on '+new Date(key.rejectedAt).toLocaleString()+'. JobPilot is using its own AI for you until you save a working key.':'Using '+key.providerLabel+' ('+key.model+') with the key ending '+key.keyEnding+'. '+key.callsToday+' of '+info.dailyCalls+' calls used today.';
document.getElementById('own-ai-remove').hidden=!key;document.getElementById('own-ai-save').disabled=!info.available;document.getElementById('own-ai-save').textContent=key?'Test and replace':'Test and save';}
async function loadOwnAi(){try{renderOwnAi(await api('/api/v1/own-ai'));}catch(error){}}
document.getElementById('own-ai-provider').addEventListener('change',ownAiPick);
document.getElementById('own-ai-save').addEventListener('click',async()=>{const button=document.getElementById('own-ai-save');const keyInput=document.getElementById('own-ai-key');button.disabled=true;statusNode.textContent='Testing your key with one short request…';
try{const info=await api('/api/v1/own-ai',{method:'PUT',body:JSON.stringify({provider:document.getElementById('own-ai-provider').value,model:document.getElementById('own-ai-model').value,apiKey:keyInput.value,acceptDataUse:document.getElementById('own-ai-accept').checked})});
keyInput.value='';statusNode.textContent='Saved. JobPilot now uses your key for your AI work.';renderOwnAi(info);}catch(error){statusNode.textContent=error.message;}finally{button.disabled=false;}});
document.getElementById('own-ai-remove').addEventListener('click',async()=>{if(!confirm('Remove your AI key? JobPilot goes back to its own AI model, within your daily share.'))return;
try{renderOwnAi(await api('/api/v1/own-ai',{method:'DELETE'}));statusNode.textContent='Your AI key was removed.';}catch(error){statusNode.textContent=error.message;}});
document.getElementById('upgrade').addEventListener('click',async()=>{statusNode.textContent='Opening Paystack…';try{const data=await api('/api/v1/billing/checkout',{method:'POST',body:'{}'});const target=new URL(data.authorizationUrl);if(target.protocol!=='https:'||!/(^|\\.)paystack\\.(com|co)$/.test(target.hostname))throw new Error('Unexpected checkout address.');location.assign(target.toString());}catch(error){statusNode.textContent=error.message;}});
document.getElementById('cancel').addEventListener('click',async()=>{if(!confirm('Stop renewing Pro? You keep Pro until the end of the paid period.'))return;try{await api('/api/v1/billing/cancel',{method:'POST',body:'{}'});statusNode.textContent='Renewal stopped.';await load();}catch(error){statusNode.textContent=error.message;}});
document.getElementById('delete').addEventListener('click',async()=>{const password=document.getElementById('delete-password').value;const confirmText=document.getElementById('delete-confirm').value.trim();if(confirmText!=='DELETE MY ACCOUNT'){statusNode.textContent='Type DELETE MY ACCOUNT to confirm.';return;}try{await api('/api/v1/account/delete',{method:'POST',body:JSON.stringify({password,confirm:confirmText})});location.assign('/login');}catch(error){statusNode.textContent=error.message;}});
load();loadMode();loadAdminLink();loadVisits();loadOwnAi();loadTelegram();loadTokens();`;
  return page(body, script, 'Account', '/account');
}

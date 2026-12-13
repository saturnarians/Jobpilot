/** Account page: plan and usage, billing, data export and account deletion. */
import { page } from './layout.ts';

/** Account page: plan and usage, upgrade or cancel through Paystack, data export and account deletion. */
export function renderAccountPage(): { html: string; nonce: string } {
  const body = `<div class="eyebrow">JobPilot · Account</div><h1>Account, billing and your data</h1>
<div id="status" role="status" aria-live="polite">Loading…</div>
<section id="billing" hidden><h2>Plan</h2><dl id="plan"></dl>
<button id="upgrade" type="button" hidden>Upgrade to Pro</button> <button id="cancel" type="button" hidden>Cancel renewal</button>
<p class="muted">Payments are handled on Paystack's secure page. JobPilot never sees your card.</p></section>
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
document.getElementById('upgrade').addEventListener('click',async()=>{statusNode.textContent='Opening Paystack…';try{const data=await api('/api/v1/billing/checkout',{method:'POST',body:'{}'});const target=new URL(data.authorizationUrl);if(target.protocol!=='https:'||!/(^|\\.)paystack\\.(com|co)$/.test(target.hostname))throw new Error('Unexpected checkout address.');location.assign(target.toString());}catch(error){statusNode.textContent=error.message;}});
document.getElementById('cancel').addEventListener('click',async()=>{if(!confirm('Stop renewing Pro? You keep Pro until the end of the paid period.'))return;try{await api('/api/v1/billing/cancel',{method:'POST',body:'{}'});statusNode.textContent='Renewal stopped.';await load();}catch(error){statusNode.textContent=error.message;}});
document.getElementById('delete').addEventListener('click',async()=>{const password=document.getElementById('delete-password').value;const confirmText=document.getElementById('delete-confirm').value.trim();if(confirmText!=='DELETE MY ACCOUNT'){statusNode.textContent='Type DELETE MY ACCOUNT to confirm.';return;}try{await api('/api/v1/account/delete',{method:'POST',body:JSON.stringify({password,confirm:confirmText})});location.assign('/login');}catch(error){statusNode.textContent=error.message;}});
load();loadVisits();`;
  return page(body, script);
}

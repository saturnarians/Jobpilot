function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

function page(body: string, script: string): { html: string; nonce: string } {
  const nonce = cryptoNonce();
  return {
    nonce,
    html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>JobPilot · Instant Apply</title>
<style>
:root{color-scheme:dark;font-family:Inter,ui-sans-serif,system-ui,sans-serif;background:#100d18;color:#f7f3ff}
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(circle at 15% 0%,#35204f 0,transparent 42%),#100d18}
main{width:min(760px,calc(100% - 32px));margin:8vh auto;padding:clamp(22px,5vw,44px);border:1px solid #ffffff20;border-radius:24px;background:#ffffff0b;box-shadow:0 24px 90px #0008}
.eyebrow{color:#c6a8ff;text-transform:uppercase;letter-spacing:.13em;font-size:12px;font-weight:700}
h1{font-size:clamp(30px,6vw,48px);line-height:1.05;margin:12px 0}p{color:#c8c0d4;line-height:1.6}
label{display:block;margin:28px 0 8px;font-weight:650}input{width:100%;padding:16px;border-radius:12px;border:1px solid #665879;background:#171220;color:white;font-size:16px}
button{margin-top:14px;padding:14px 20px;border:0;border-radius:12px;background:#b28aff;color:#1a1026;font-weight:800;font-size:15px;cursor:pointer}
button:disabled{opacity:.6;cursor:wait}.muted{font-size:13px;color:#a79db4}#status{margin-top:22px;padding:16px;border-radius:12px;background:#ffffff0b;white-space:pre-wrap}
dl{display:grid;grid-template-columns:130px 1fr;gap:12px;margin-top:24px}dt{color:#bda7dc;font-weight:700}dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
a{color:#c6a8ff}#job{margin-top:20px;padding-top:12px;border-top:1px solid #ffffff20}
#prepare{margin-top:28px;padding-top:12px;border-top:1px solid #ffffff20}#prep-status:not(:empty){margin-top:18px;padding:14px;border-radius:12px;background:#ffffff0b}#requirements{list-style:none;padding:0}#requirements li{margin:14px 0;padding:14px;border:1px solid #ffffff20;border-radius:12px}#requirements button{margin:8px 8px 0 0;padding:10px 14px;font-size:14px}label.check{display:flex;gap:10px;align-items:flex-start;font-weight:500}label.check input{width:auto;margin-top:4px}#materials{list-style:none;padding:0}#materials li{margin:12px 0;padding:14px;border:1px solid #ffffff20;border-radius:12px}#materials button{margin:8px 8px 0 0;padding:10px 14px;font-size:14px}
textarea{width:100%;padding:14px;border-radius:12px;border:1px solid #665879;background:#171220;color:white;font:inherit;font-size:15px}select{width:100%;margin-top:8px;padding:12px;border-radius:10px;border:1px solid #665879;background:#171220;color:white;font-size:15px}.requirement{margin:0;color:#f7f3ff}.state{margin:6px 0 0;font-size:14px}.state-verified_match{color:#8ee6a8}.state-confirmed_gap{color:#ffb38a}#add-fact input+input{margin-top:8px}
pre{white-space:pre-wrap;overflow-wrap:anywhere;padding:16px;border-radius:12px;background:#171220;font:inherit;line-height:1.6}
</style></head><body><main>${body}</main><script nonce="${nonce}">${script}</script></body></html>`,
  };
}

import { randomBytes } from 'node:crypto';

function cryptoNonce(): string {
  // Nonce is only a CSP allowance for this one generated page response.
  return randomBytes(18).toString('hex');
}

export function renderLoginPage(returnTo = '/launch'): { html: string; nonce: string } {
  const safeReturnTo = returnTo === '/launch' || returnTo.startsWith('/extension/authorize?') ? returnTo : '/launch';
  const body = `<div class="eyebrow">JobPilot · Account</div><h1>Welcome back.</h1>
<p>Sign in with your verified JobPilot account to continue.</p>
<form id="login"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<button id="submit" type="submit">Sign in</button></form><div id="status" role="status" aria-live="polite"></div>
<p class="muted">New accounts must be registered and email-verified before sign-in. <a href="/launch">Back to URL launcher</a></p>`;
  const script = `const returnTo=${JSON.stringify(safeReturnTo).replace(/</g, '\\u003c')};const form=document.getElementById('login');const button=document.getElementById('submit');const status=document.getElementById('status');form.addEventListener('submit',async(event)=>{event.preventDefault();button.disabled=true;status.textContent='Signing in…';try{const response=await fetch('/api/v1/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:document.getElementById('email').value,password:document.getElementById('password').value})});const result=await response.json();if(!response.ok)throw new Error(result.error?.message||'Sign in failed.');location.assign(returnTo);}catch(error){status.textContent=error instanceof Error?error.message:'Sign in failed.';button.disabled=false;}});`;
  return page(body, script);
}

export interface ExtensionAuthorizePageInput {
  extensionId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  nonce: string;
  scopes: string[];
}

export function renderExtensionAuthorizePage(input: ExtensionAuthorizePageInput): { html: string; nonce: string } {
  const safeInput = JSON.stringify(input).replace(/</g, '\\u003c');
  const body = `<div class="eyebrow">JobPilot · Browser extension</div><h1>Connect your browser.</h1>
<p>The JobPilot extension is requesting permission to create Instant Apply intake sessions and read their processing status.</p>
<ul><li>Capture a job page only after you click the extension.</li><li>Send the page details only after you review and confirm them.</li><li>Create and view Instant Apply sessions in your own JobPilot account.</li></ul>
<p class="muted">It cannot access your CV, profile facts, applications, employer accounts or submit applications.</p>
<button id="authorize" type="button">Authorize JobPilot extension</button><div id="status" role="status" aria-live="polite"></div>
<p class="muted"><a href="/launch">Cancel and return to JobPilot</a></p>`;
  const script = `const auth=${safeInput};const button=document.getElementById('authorize');const status=document.getElementById('status');button.addEventListener('click',async()=>{button.disabled=true;status.textContent='Creating a one-time authorization code…';try{const response=await fetch('/api/v1/extension/authorization-codes',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(auth)});const result=await response.json();if(!response.ok)throw new Error(result.error?.message||'Could not authorize the extension.');const callback=new URL(auth.redirectUri);callback.searchParams.set('code',result.data.code);callback.searchParams.set('state',auth.state);location.assign(callback.toString());}catch(error){status.textContent=error instanceof Error?error.message:'Authorization failed.';button.disabled=false;}});`;
  return page(body, script);
}

export function renderLauncherPage(initialUrl = ''): { html: string; nonce: string } {
  const body = `<div class="eyebrow">JobPilot · Instant Apply</div><h1>Start with a job link.</h1>
<p>Paste a public job-page URL. JobPilot will validate the destination, extract the listing and prepare it for your review. Nothing is submitted to an employer.</p>
<form id="intake"><label for="job-url">Job page URL</label><input id="job-url" name="url" type="url" inputmode="url" maxlength="2048" placeholder="https://company.com/careers/job" value="${escapeHtml(initialUrl)}" required>
<label style="display:flex;align-items:flex-start;gap:10px;font-weight:500"><input id="consent" type="checkbox" required style="width:auto;margin-top:4px">I agree that JobPilot may retrieve and extract this public job page for my review.</label><button id="submit" type="submit">Preview this job</button></form><div id="status" role="status" aria-live="polite">Sign in to JobPilot in this browser before starting an intake. <a href="/login">Sign in</a></div>
<p class="muted">Only public HTTPS pages are supported. We do not access cookies, passwords, private pages or internal network addresses.</p>`;
  const script = `const form=document.getElementById('intake');const input=document.getElementById('job-url');const button=document.getElementById('submit');const status=document.getElementById('status');let idempotencyKey=null;input.addEventListener('input',()=>{idempotencyKey=null;});form.addEventListener('submit',async(event)=>{event.preventDefault();button.disabled=true;status.textContent='Validating the job page and creating your session…';idempotencyKey=idempotencyKey||crypto.randomUUID();try{const response=await fetch('/api/v1/instant-apply/intakes',{method:'POST',headers:{'content-type':'application/json','idempotency-key':idempotencyKey},body:JSON.stringify({sourceUrl:input.value.trim(),consent:{processJobPage:document.getElementById('consent').checked,policyVersion:'1'}})});const result=await response.json();if(!response.ok)throw new Error(result.error?.message||'Could not start this job preview.');location.assign('/instant-apply/sessions/'+encodeURIComponent(result.data.sessionId));}catch(error){status.textContent=error instanceof Error?error.message:'Something went wrong.';button.disabled=false;}});`;
  return page(body, script);
}

export function renderSessionPage(sessionId: string): { html: string; nonce: string } {
  const safeId = escapeHtml(sessionId);
  const body = `<div class="eyebrow">JobPilot · Job preview</div><h1>Review the extracted job.</h1>
<p>Extraction is performed in the background. Check the details before continuing with matching or application preparation.</p>
<div id="status" role="status" aria-live="polite">Loading your session…</div><section id="job" hidden><dl id="details"></dl><p class="muted">Extracted information is unverified third-party content. Confirm it before using it in an application.</p><a id="source" rel="noopener noreferrer" target="_blank">Open original job page ↗</a></section>
<section id="prepare" hidden><h2>Prepare your application</h2><p class="muted">Matching and drafts use only the profile facts you have entered. Nothing is sent to the employer.</p>
<h3>Requirements</h3><p class="muted">For each requirement, link a profile fact that shows you have it, or mark it as a gap. Drafts only claim facts you link here. Confirm a fact to make it a verified match.</p>
<ul id="requirements"></ul><p id="requirements-empty" class="muted" hidden>No requirement list was found on this job page. Use the keyword check below.</p>
<div id="add-fact"><label for="fact-key">Add a profile fact</label><input id="fact-key" type="text" maxlength="80" placeholder="e.g. skills" autocomplete="off"><input id="fact-value" type="text" maxlength="2000" placeholder="e.g. Excel, KoboToolbox" aria-label="Fact value" autocomplete="off"><button id="fact-add" type="button">Add fact</button></div>
<label for="keywords">Skills or keywords to check (comma-separated)</label><input id="keywords" type="text" maxlength="600" autocomplete="off">
<button id="match" type="button">Check match</button> <button id="draft" type="button">Draft cover letter</button> <button id="cv" type="button">Draft tailored CV</button>
<label for="questions">Screening questions from the employer's form (one per line)</label><textarea id="questions" rows="4" maxlength="7500"></textarea><button id="answers" type="button">Draft answers</button>
<div id="prep-status" role="status" aria-live="polite"></div><dl id="match-result" hidden></dl><pre id="draft-result" hidden></pre>
<h3>Your drafts</h3><p class="muted">Approve each draft you want to use. Only approved drafts can be taken to the employer site, and JobPilot never submits for you.</p><ul id="materials"></ul>
<label class="check"><input id="handoff-consent" type="checkbox"> I will check every field and submit the application myself on the employer site.</label><button id="handoff" type="button">Open employer site with approved drafts</button></section>
<p><a href="/launch">← Start another job preview</a> · <a href="/login">Sign in</a></p>`;
  const script = `const sessionId='${safeId}';const status=document.getElementById('status');const job=document.getElementById('job');const details=document.getElementById('details');const source=document.getElementById('source');let finished=false;async function refresh(){try{const response=await fetch('/api/v1/instant-apply/sessions/'+encodeURIComponent(sessionId),{cache:'no-store'});const result=await response.json();if(!response.ok)throw new Error(result.error?.message||'Session unavailable.');const session=result.data;status.textContent='Status: '+session.status;if(session.status==='EXTRACTED'){finished=true;job.hidden=false;prepare.hidden=false;loadRequirements();loadMaterials();source.href=session.sourceUrl;source.textContent=session.sourceUrl;const fields=[['Job title',session.job?.title],['Company',session.job?.company],['Location',session.job?.location],['Employment type',session.job?.employmentType],['Date posted',session.job?.datePosted],['Description',session.job?.description]];details.replaceChildren();for(const [label,value] of fields){if(!value)continue;const dt=document.createElement('dt');dt.textContent=label;const dd=document.createElement('dd');dd.textContent=value;details.append(dt,dd);}}else if(session.status==='FAILED'||session.status==='CANCELLED'){finished=true;status.textContent=session.errorMessage||('Session '+session.status.toLowerCase()+'.');}}catch(error){finished=true;status.textContent=error instanceof Error?error.message:'Could not load session.';}}const prepare=document.getElementById('prepare');const keywords=document.getElementById('keywords');const matchButton=document.getElementById('match');const draftButton=document.getElementById('draft');const prepStatus=document.getElementById('prep-status');const matchResult=document.getElementById('match-result');const draftResult=document.getElementById('draft-result');async function post(path,body){const response=await fetch('/api/v1/instant-apply/sessions/'+encodeURIComponent(sessionId)+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body||{})});const result=await response.json();if(!response.ok)throw new Error(result.error?.message||'Request failed.');return result.data;}async function act(button,message,work){button.disabled=true;prepStatus.textContent=message;try{await work();}catch(error){prepStatus.textContent=error instanceof Error?error.message:'Request failed.';}finally{button.disabled=false;}}matchButton.addEventListener('click',()=>act(matchButton,'Checking match…',async()=>{const terms=keywords.value.split(',').map((term)=>term.trim()).filter(Boolean).slice(0,30);const data=await post('/match',{keywords:terms});matchResult.replaceChildren();for(const [label,value] of [['Score',data.score+'/100 · '+data.band],['In your profile',data.matchedTerms.join(', ')||'None'],['Not in your profile',data.missingTerms.join(', ')||'None'],['Why',data.reasons.join('\\n')]]){const dt=document.createElement('dt');dt.textContent=label;const dd=document.createElement('dd');dd.textContent=value;matchResult.append(dt,dd);}matchResult.hidden=false;prepStatus.textContent=terms.length?'':'Add skills or keywords above for a more useful match.';}));draftButton.addEventListener('click',()=>act(draftButton,'Drafting from your profile facts…',async()=>{const data=await post('/draft-materials');draftResult.textContent=data.coverLetter;draftResult.hidden=false;prepStatus.textContent='Draft saved for your review. '+data.warnings.join(' ');await loadMaterials();}));const STATE_LABELS={VERIFIED_MATCH:'Verified match',NOT_EVIDENCED:'Not evidenced',CONFIRMED_GAP:'Confirmed gap'};
const requirementList=document.getElementById('requirements');const requirementsEmpty=document.getElementById('requirements-empty');
async function api(path,options){const response=await fetch(path,Object.assign({headers:{'content-type':'application/json'}},options||{}));const result=await response.json();if(!response.ok)throw new Error(result.error?.message||'Request failed.');return result.data;}
function el(tag,text,attributes){const node=document.createElement(tag);if(text)node.textContent=text;for(const name in (attributes||{}))node.setAttribute(name,attributes[name]);return node;}
async function loadRequirements(){try{const [items,facts]=await Promise.all([api('/api/v1/instant-apply/sessions/'+encodeURIComponent(sessionId)+'/requirements'),api('/api/v1/profile/facts')]);renderRequirements(items,facts);}catch(error){prepStatus.textContent=error instanceof Error?error.message:'Could not load requirements.';}}
function renderRequirements(items,facts){requirementList.replaceChildren();requirementsEmpty.hidden=items.length>0;for(const item of items){const row=el('li',null,{'data-index':String(item.index)});row.append(el('p',item.text,{class:'requirement'}));row.append(el('p',STATE_LABELS[item.state]+' · '+item.reason,{class:'state state-'+item.state.toLowerCase()}));
const select=el('select',null,{'aria-label':'Supporting fact for requirement '+(item.index+1)});select.append(el('option','Choose a supporting fact…',{value:''}));const preferred=item.factId||item.suggestedFactIds[0]||'';for(const fact of facts){const option=el('option',fact.key+': '+fact.value+(fact.verified?' (confirmed)':' (unconfirmed)'),{value:fact.id});if(fact.id===preferred)option.selected=true;select.append(option);}row.append(select);
row.append(el('button','I have this',{type:'button','data-action':'have'}),el('button','I don’t have this',{type:'button','data-action':'gap'}));if(item.status)row.append(el('button','Clear',{type:'button','data-action':'clear'}));const linked=facts.find((fact)=>fact.id===item.factId);if(linked&&!linked.verified)row.append(el('button','Confirm “'+linked.key+'”',{type:'button','data-action':'confirm','data-fact':linked.id}));requirementList.append(row);}}
requirementList.addEventListener('click',(event)=>{const button=event.target.closest('button[data-action]');if(!button)return;const row=button.closest('li');const index=row.getAttribute('data-index');const action=button.getAttribute('data-action');act(button,'Saving…',async()=>{if(action==='confirm'){await api('/api/v1/profile/facts/'+encodeURIComponent(button.getAttribute('data-fact'))+'/confirm',{method:'POST'});}else{const factId=row.querySelector('select').value;if(action==='have'&&!factId)throw new Error('Choose or add a supporting fact first.');await api('/api/v1/instant-apply/sessions/'+encodeURIComponent(sessionId)+'/requirements/'+index,{method:'PUT',body:JSON.stringify(action==='have'?{status:'HAVE',factId:factId}:{status:action==='gap'?'GAP':null})});}prepStatus.textContent='';await loadRequirements();});});
const factAdd=document.getElementById('fact-add');factAdd.addEventListener('click',()=>act(factAdd,'Adding fact…',async()=>{const key=document.getElementById('fact-key').value.trim();const value=document.getElementById('fact-value').value.trim();if(!key||!value)throw new Error('Enter both a fact name and a value.');await api('/api/v1/profile/facts',{method:'POST',body:JSON.stringify({key:key,value:value})});document.getElementById('fact-key').value='';document.getElementById('fact-value').value='';prepStatus.textContent='Fact added. Link it to a requirement and confirm it.';await loadRequirements();}));
const cvButton=document.getElementById('cv');cvButton.addEventListener('click',()=>act(cvButton,'Drafting CV highlights from your linked facts…',async()=>{const data=await post('/tailored-cv');draftResult.textContent=data.content;draftResult.hidden=false;prepStatus.textContent='CV draft saved for your review. '+data.warnings.join(' ');await loadMaterials();}));
const answersButton=document.getElementById('answers');answersButton.addEventListener('click',()=>act(answersButton,'Drafting answers from your linked facts…',async()=>{const questions=document.getElementById('questions').value.split(/\\r?\\n/).map((line)=>line.trim()).filter(Boolean);if(!questions.length)throw new Error('Paste at least one question.');const data=await post('/screening-answers',{questions:questions});draftResult.textContent=data.content;draftResult.hidden=false;prepStatus.textContent='Answers saved for your review. '+data.warnings.join(' ');await loadMaterials();}));
const TYPE_LABELS={COVER_LETTER:'Cover letter',TAILORED_CV:'Tailored CV',SCREENING_ANSWERS:'Screening answers'};const REVIEW_LABELS={NEEDS_USER_REVIEW:'Needs your review',APPROVED:'Approved',REJECTED:'Rejected'};
const materialList=document.getElementById('materials');let sessionMaterials=[];
async function loadMaterials(){try{sessionMaterials=(await api('/api/v1/materials')).filter((item)=>item.instantApplySessionId===sessionId);materialList.replaceChildren();for(const item of sessionMaterials){const row=el('li',null,{'data-material':item.id});row.append(el('p',TYPE_LABELS[item.type]+' · '+REVIEW_LABELS[item.reviewStatus]+' · '+new Date(item.createdAt).toLocaleString(),{class:'requirement'}));row.append(el('p',item.content.slice(0,240)+(item.content.length>240?'…':''),{class:'muted'}));if(item.reviewStatus!=='APPROVED')row.append(el('button','Approve',{type:'button','data-review':'APPROVED'}));if(item.reviewStatus!=='REJECTED')row.append(el('button','Reject',{type:'button','data-review':'REJECTED'}));materialList.append(row);}}catch(error){prepStatus.textContent=error instanceof Error?error.message:'Could not load drafts.';}}
materialList.addEventListener('click',(event)=>{const button=event.target.closest('button[data-review]');if(!button)return;const id=button.closest('li').getAttribute('data-material');act(button,'Saving review…',async()=>{await api('/api/v1/materials/'+encodeURIComponent(id)+'/review',{method:'PATCH',body:JSON.stringify({status:button.getAttribute('data-review')})});prepStatus.textContent='';await loadMaterials();});});
const handoffButton=document.getElementById('handoff');handoffButton.addEventListener('click',()=>act(handoffButton,'Checking your approved drafts…',async()=>{if(!document.getElementById('handoff-consent').checked)throw new Error('Tick the box to confirm you will submit the application yourself.');const approved=sessionMaterials.filter((item)=>item.reviewStatus==='APPROVED').map((item)=>item.id);if(!approved.length)throw new Error('Approve at least one draft first.');const data=await post('/prepare',{consent:true,materialIds:approved});if(new URL(data.applyUrl).protocol!=='https:')throw new Error('The employer link is not a secure HTTPS address.');window.open(data.applyUrl,'_blank','noopener');prepStatus.textContent=data.notice;}));
refresh();const timer=setInterval(()=>{if(finished){clearInterval(timer);return;}refresh();},1500);`;
  return page(body, script);
}

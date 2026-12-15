/** Dashboard page: what needs you now, plan and usage, applications and recent form fills. */
import { page } from './layout.ts';

const STATUS_LABEL: Record<string, string> = {
  QUEUED: 'Queued', RUNNING: 'Filling…', READY_FOR_REVIEW: 'Filled; review and submit', NEEDS_USER_INPUT: 'Needs your answers',
  BLOCKED: 'Stopped (sign-in or check)', FAILED: 'Failed', SUBMITTED: 'Submitted (confirmed)', SUBMISSION_UNKNOWN: 'Submission not confirmed',
};

export function renderDashboardPage(): { html: string; nonce: string } {
  const body = `<h1>Your applications</h1>
<div id="status" role="status" aria-live="polite">Loading…</div>
<div class="dash"><div class="dash-main">
<section id="coach" class="notice" hidden aria-labelledby="coach-title"><h2 id="coach-title">No matches this week</h2><p id="coach-message"></p>
<p class="muted">Nothing changes unless you press Apply. You can change it back on the jobs page.</p><p class="actions"><button id="coach-accept" type="button">Apply</button> <button id="coach-dismiss" type="button" class="secondary">No thanks</button> <span id="coach-note" role="status" class="muted"></span></p></section>
<section id="actions" hidden><h2>Needs you</h2><ol id="action-list" class="cards"></ol><p id="no-actions" class="muted" hidden>Nothing needs you right now.</p></section>
<section id="queue" hidden><h2>Your queue</h2><p class="muted">Jobs that scored at or above your minimum. Nothing is submitted for you. <a href="/jobs?view=recommended">All recommendations</a></p>
<p id="no-queue" class="muted" hidden>Your queue is empty. <a href="/jobs">Save a job search</a> and JobPilot will fill it with good matches.</p>
<div id="bulk" class="actions" hidden><button id="bulk-prepare" type="button">Prepare selected</button> <button id="bulk-approve" type="button" class="secondary">Approve selected</button> <button id="bulk-dismiss" type="button" class="secondary">Dismiss selected</button>
<span id="bulk-note" class="muted"></span></div>
<table id="queue-table" hidden><thead><tr><th scope="col"><input id="select-all" type="checkbox" aria-label="Select all"></th><th scope="col">Fit</th><th scope="col">Role</th><th scope="col">Company</th><th scope="col">Status</th><th scope="col"><span class="visually-hidden">Actions</span></th></tr></thead><tbody></tbody></table>
<p id="queue-result" class="muted" role="status"></p></section>
<div class="pair"><section id="applications" hidden><h2>Recent applications</h2><p id="no-applications" class="muted" hidden>No applications yet. <a href="/launch">Analyse a job</a> to start.</p>
<table id="application-table" hidden><thead><tr><th scope="col">Role</th><th scope="col">Company</th><th scope="col">Status</th><th scope="col">Updated</th></tr></thead><tbody></tbody></table></section>
<section id="fills" hidden><h2>Recent form fills</h2><table id="fill-table"><thead><tr><th scope="col">Site</th><th scope="col">Result</th><th scope="col">Updated</th><th scope="col"><span class="visually-hidden">Open</span></th></tr></thead><tbody></tbody></table></section></div>
<section id="accuracy" hidden><h2>Form-fill accuracy <span class="muted">(last 30 days)</span></h2>
<p id="accuracy-summary"></p>
<table id="accuracy-table"><thead><tr><th scope="col">Site</th><th scope="col">Forms</th><th scope="col">Filled by JobPilot</th><th scope="col">Correct (reviewed)</th><th scope="col">Left for you</th></tr></thead><tbody></tbody></table>
<p class="muted">"Filled by JobPilot" is the share of fields needing an answer that it filled and checked. "Correct" counts only forms you reviewed, so it stays honest. Only you see these numbers; operators see totals without names or values.</p></section>
<section id="agents" hidden><h2>Your agents</h2><p class="muted">Agents act for you in the background, with your account only and never more than you can do yourself. Nothing is submitted for you unless you allowed it.</p><ul id="agent-list" class="cards"></ul><p id="agent-note" role="status" class="muted"></p></section>
</div><div class="dash-side">
<section id="mode-card" hidden aria-labelledby="mode-title"><h2 id="mode-title">Autopilot</h2><p><strong id="mode-name"></strong></p><p id="mode-detail" class="muted"></p><a class="button quiet" href="/account#mode">Change</a></section>
<section id="progress" hidden aria-labelledby="progress-title"><h2 id="progress-title">Your progress</h2>
<div class="progress-ring"><svg viewBox="0 0 120 120" aria-hidden="true"><circle class="track" cx="60" cy="60" r="52"/><circle id="ring-value" class="value" cx="60" cy="60" r="52" pathLength="100" stroke-dasharray="0 100"/></svg><p><strong id="ring-count"></strong><span id="ring-label"></span></p></div>
<dl id="progress-list" class="legend"></dl></section>
<section id="glance" hidden><h2>At a glance</h2><dl id="summary"></dl></section>
</div></div>`;
  const script = `const statusNode=document.getElementById('status');const LABEL=${JSON.stringify(STATUS_LABEL)};
function el(tag,text,attributes){const node=document.createElement(tag);if(text)node.textContent=text;for(const name in (attributes||{}))node.setAttribute(name,attributes[name]);return node;}
const APP={DRAFT:['Draft','off'],READY:['Ready','ok'],QUEUED:['Queued','off'],RUNNING:['In progress','off'],NEEDS_REVIEW:['Needs review','degraded'],BLOCKED:['Needs you','degraded'],SUBMITTED:['Submitted','ok'],FAILED:['Failed','down'],CANCELLED:['Cancelled','off'],SUBMISSION_UNKNOWN:['Not confirmed','degraded']};
const when=(value)=>value?new Date(value).toLocaleDateString():'—';
function row(cells){const tr=document.createElement('tr');for(const cell of cells){const td=document.createElement('td');if(cell instanceof Node)td.append(cell);else td.textContent=cell;tr.append(td);}return tr;}
async function load(){try{const response=await fetch('/api/v1/dashboard');const result=await response.json().catch(()=>({}));
if(response.status===401){location.replace('/login');return;}
if(!response.ok)throw new Error(result.error?.message||'Could not load the dashboard.');const data=result.data;
const list=document.getElementById('action-list');list.replaceChildren();for(const action of data.nextActions){const item=el('li','',{class:action.priority==='high'?'high':''});const link=el('a',action.title,{href:action.href});item.append(el('strong','',{}),el('p',action.detail,{class:'muted'}));item.firstChild.append(link);list.append(item);}
document.getElementById('no-actions').hidden=data.nextActions.length>0;
const coach=document.getElementById('coach');coach.hidden=!data.suggestion;if(data.suggestion){coach.dataset.id=data.suggestion.id;document.getElementById('coach-message').textContent=data.suggestion.message;}
const limit=(value)=>value===null?'unlimited':String(value);const summary=document.getElementById('summary');summary.replaceChildren();
for(const [label,value] of [['Signed in as',data.account.email||'—'],['Plan',data.account.plan==='SELF_HOSTED'?'Self-hosted (no limits)':data.account.plan],['Form fills this month',data.account.usage.rehearsals+' of '+limit(data.account.limits.rehearsalsPerMonth)],['Drafts this month',data.account.usage.drafts+' of '+limit(data.account.limits.draftsPerMonth)],['Resume',data.resume.exists?'Version '+data.resume.version+', updated '+when(data.resume.updatedAt):'Not started'],['Saved answers',String(data.savedAnswers)],['Applications',String(data.applications.total)]])summary.append(el('dt',label),el('dd',value));
const count=(...names)=>names.reduce((sum,name)=>sum+(data.applications.byStatus[name]||0),0);const total=data.applications.total;const sent=count('SUBMITTED');
document.getElementById('ring-value').setAttribute('stroke-dasharray',(total?sent/total*100:0)+' 100');document.getElementById('ring-count').textContent=String(sent);document.getElementById('ring-label').textContent='of '+total+' submitted';
document.getElementById('progress-list').replaceChildren(...[['Submitted',sent,'ok'],['Needs you',count('NEEDS_REVIEW','BLOCKED','SUBMISSION_UNKNOWN'),'degraded'],['In progress',count('DRAFT','READY','QUEUED','RUNNING'),'active'],['Stopped',count('FAILED','CANCELLED'),'off']].flatMap(([label,value,level])=>[el('dt',label,{class:'dot-'+level}),el('dd',String(value))]));
const appBody=document.querySelector('#application-table tbody');appBody.replaceChildren();for(const app of data.applications.recent)appBody.append(row([app.jobTitle,app.companyName,el('span',APP[app.status]?.[0]||app.status,{class:'badge level-'+(APP[app.status]?.[1]||'off')}),when(app.updatedAt)]));
document.getElementById('application-table').hidden=data.applications.total===0;document.getElementById('no-applications').hidden=data.applications.total>0;
const fillBody=document.querySelector('#fill-table tbody');fillBody.replaceChildren();for(const run of data.prefill)fillBody.append(row([run.site||'—',LABEL[run.status]||run.status,when(run.updatedAt),el('a','Open',{href:'/instant-apply/sessions/'+run.sessionId})]));
const QUEUE={QUEUED:'New match',PREPARING:'Reading the job page…',READY:'Ready for your review',FAILED:'Could not read the page'};
const FILL={REQUESTED:'form fill started',UNSUPPORTED:'form not supported, apply by hand',NO_PROFILE:'no profile to fill with',PLAN_LIMIT:'monthly fills used',ERROR:'form fill failed'};
const queueBody=document.querySelector('#queue-table tbody');queueBody.replaceChildren();
for(const item of data.queue.items){const actions=el('span');
if(item.sessionId){actions.append(el('a',item.status==='READY'?'Review':'Open',{href:'/instant-apply/sessions/'+item.sessionId}));}
else actions.append(el('a','Prepare',{href:'/jobs?view=recommended'}));
const pick=el('input','',{type:'checkbox','aria-label':'Select '+item.title+' at '+item.company});pick.dataset.jobId=item.jobId;pick.addEventListener('change',updateBulk);
// Workday needs your own sign-in, so JobPilot never fills it on the server; the extension fills it in your Chrome.
const workday=/(^|\\.)myworkday(jobs|site)\\.com$/i.test((()=>{try{return new URL(item.applyUrl||item.sourceUrl||'').hostname;}catch{return '';}})());
const status=(QUEUE[item.status]||item.status)+(item.preparedBy==='PIPELINE'?' · automatic':'')+(workday&&item.status==='READY'?' · Workday: sign in and fill it with the extension':item.fillState?' · '+(item.fillStatus?LABEL[item.fillStatus]||item.fillStatus:FILL[item.fillState]||''):'');
queueBody.append(row([pick,el('span',item.score+'/10',{class:'score'}),item.title,item.company,status,actions]));}
document.getElementById('queue-table').hidden=data.queue.items.length===0;document.getElementById('no-queue').hidden=data.queue.items.length>0;document.getElementById('queue').hidden=false;
document.getElementById('bulk').hidden=data.queue.items.length===0;document.getElementById('select-all').checked=false;updateBulk();
document.getElementById('fills').hidden=data.prefill.length===0;document.getElementById('admin-link').hidden=data.account.role==='USER';
for(const id of ['actions','progress','glance','applications'])document.getElementById(id).hidden=false;statusNode.textContent='';}catch(error){statusNode.textContent=error.message;}}
function selected(){return [...document.querySelectorAll('#queue-table tbody input[type=checkbox]:checked')].map((box)=>box.dataset.jobId);}
function updateBulk(){const count=selected().length;for(const id of ['bulk-prepare','bulk-approve','bulk-dismiss'])document.getElementById(id).disabled=count===0;
const prepare=document.getElementById('bulk-prepare');if(prepare.dataset.confirm==='1'&&count===0){prepare.dataset.confirm='';prepare.textContent='Prepare selected';document.getElementById('bulk-note').textContent='';}}
document.getElementById('select-all').addEventListener('change',(event)=>{for(const box of document.querySelectorAll('#queue-table tbody input[type=checkbox]'))box.checked=event.target.checked;updateBulk();});
const BULK_ERROR={DAILY_CAP:'over today’s limit',NOT_READY:'not ready yet',ALREADY_PREPARED:'already being prepared',NOT_FOUND:'not in your queue',NO_URL:'no job page',PREPARE_REJECTED:'page could not be read'};
async function bulk(action){const jobIds=selected();if(!jobIds.length)return;const note=document.getElementById('bulk-note');
const prepare=document.getElementById('bulk-prepare');
if(action==='prepare'&&prepare.dataset.confirm!=='1'){prepare.dataset.confirm='1';prepare.textContent='I agree, prepare '+jobIds.length;
note.textContent=' I agree that JobPilot may retrieve and extract these public job pages for my review.';return;}
note.textContent='Working…';
const response=await fetch('/api/v1/queue/bulk',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action,jobIds,consent:action==='prepare'?{processJobPage:true,policyVersion:'1'}:undefined})});
const body=await response.json().catch(()=>({}));prepare.dataset.confirm='';prepare.textContent='Prepare selected';
if(!response.ok){note.textContent=body.error?.message||'That did not work.';return;}
const problems={};for(const item of body.data.results)if(!item.ok)problems[item.error]=(problems[item.error]||0)+1;
document.getElementById('queue-result').textContent=body.data.succeeded+' done.'+Object.entries(problems).map(([code,count])=>' '+count+' '+(BULK_ERROR[code]||code)+'.').join('');
note.textContent='';load();}
for(const action of ['prepare','approve','dismiss'])document.getElementById('bulk-'+action).addEventListener('click',()=>bulk(action));
const pct=(value)=>value===null||value===undefined?'—':Math.round(value*100)+'%';
async function decideSuggestion(action){const note=document.getElementById('coach-note');const id=document.getElementById('coach').dataset.id;
for(const button of document.querySelectorAll('#coach button'))button.disabled=true;
try{const response=await fetch('/api/v1/match-suggestions/'+id+'/'+action,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});const result=await response.json().catch(()=>({}));
if(!response.ok)throw new Error(result.error?.message||'Could not save that.');
note.textContent=action==='accept'?'Done. Your search is re-scored on the next pass, usually within the hour.':'OK, no change.';setTimeout(()=>{document.getElementById('coach').hidden=true;},2500);}
catch(error){note.textContent=error.message;for(const button of document.querySelectorAll('#coach button'))button.disabled=false;}}
document.getElementById('coach-accept').addEventListener('click',()=>decideSuggestion('accept'));
document.getElementById('coach-dismiss').addEventListener('click',()=>decideSuggestion('dismiss'));
async function loadAccuracy(){try{const response=await fetch('/api/v1/accuracy?days=30');if(!response.ok)return;const {data}=await response.json();if(!data.total.runs)return;
const total=data.total;document.getElementById('accuracy-summary').textContent=total.runs+' form fill(s): JobPilot filled '+pct(total.coverage)+' of the fields needing an answer. '
+(total.reviewedRuns?pct(total.accuracy)+' of filled fields were correct across '+total.reviewedRuns+' reviewed form(s)'+(total.aiReviewed?' (AI-matched fields: '+pct(total.aiAccuracy)+')':'')+'.':'Review a filled form to measure how many fields were right.')
+(total.didNotStick?' '+total.didNotStick+' value(s) did not stick.':'')+(total.blocked?' '+total.blocked+' stopped at a sign-in or check.':'');
const body=document.querySelector('#accuracy-table tbody');body.replaceChildren();for(const site of data.bySite.slice(0,10))body.append(row([site.name,String(site.runs),pct(site.coverage),site.reviewedRuns?pct(site.accuracy)+' ('+site.reviewedRuns+')':'not reviewed',String(site.leftForYou)]));
document.getElementById('accuracy').hidden=false;}catch{}}
function showAgents(list){document.getElementById('agent-list').replaceChildren(...list.map((agent)=>{const on=agent.enabled&&agent.allowed;const item=el('li');
const button=el('button',agent.enabled?'Turn off':'Turn on',{type:'button',class:'secondary','aria-label':(agent.enabled?'Turn off ':'Turn on ')+agent.name});button.disabled=!agent.allowed;
button.addEventListener('click',async()=>{button.disabled=true;const note=document.getElementById('agent-note');try{const response=await fetch('/api/v1/agents/'+agent.id,{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify({enabled:!agent.enabled})});
const result=await response.json().catch(()=>({}));if(!response.ok)throw new Error(result.error?.message||'Could not save that.');showAgents(result.data);note.textContent=agent.name+' is '+(agent.enabled?'off.':'on.');}catch(error){note.textContent=error.message;button.disabled=false;}});
item.append(el('strong',agent.name),document.createTextNode(' '),el('span',on?'On':agent.allowed?'Off':'Turned off by JobPilot',{class:'badge level-'+(on?'ok':'off')}),el('p',agent.description,{class:'muted'}),
el('p',agent.lastRun?'Last active '+new Date(agent.lastRun.at).toLocaleString()+': '+agent.lastRun.summary+'.':'No activity in the last 30 days.',{class:'muted'}),button);return item;}));}
async function loadAgents(){try{const response=await fetch('/api/v1/agents');if(!response.ok)return;showAgents((await response.json()).data);document.getElementById('agents').hidden=false;}catch{}}
const MODES={MANUAL:['You submit everything','JobPilot fills forms and never presses Submit.'],APPROVAL_REQUIRED:['Asks before submitting','JobPilot submits only a form you checked.'],AUTONOMOUS:['Review is optional','You can tick a job to submit it without a review.']};
async function loadMode(){try{const response=await fetch('/api/v1/autopilot');if(!response.ok)return;const {data}=await response.json();const [name,detail]=MODES[data.executionMode];
document.getElementById('mode-name').textContent=name;document.getElementById('mode-detail').textContent=data.submitAvailable?detail:'Submitting is turned off on this server, so you submit on the employer’s site.';document.getElementById('mode-card').hidden=false;}catch{}}
load();loadMode();loadAccuracy();loadAgents();`;
  return page(body, script, 'Dashboard', '/dashboard');
}

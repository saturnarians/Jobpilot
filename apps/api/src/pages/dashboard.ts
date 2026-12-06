/** Dashboard page: what needs you now, plan and usage, applications and recent form fills. */
import { page } from './layout.ts';

const STATUS_LABEL: Record<string, string> = {
  QUEUED: 'Queued', RUNNING: 'Filling…', READY_FOR_REVIEW: 'Filled; review and submit', NEEDS_USER_INPUT: 'Needs your answers',
  BLOCKED: 'Stopped (sign-in or check)', FAILED: 'Failed', SUBMITTED: 'Submitted (confirmed)', SUBMISSION_UNKNOWN: 'Submission not confirmed',
};

export function renderDashboardPage(): { html: string; nonce: string } {
  const body = `<div class="eyebrow">JobPilot · Dashboard</div><h1>Your applications</h1>
<div id="status" role="status" aria-live="polite">Loading…</div>
<section id="actions" hidden><h2>Needs you</h2><ol id="action-list" class="cards"></ol><p id="no-actions" class="muted" hidden>Nothing needs you right now.</p></section>
<section id="queue" hidden><h2>Your queue</h2><p class="muted">Jobs that scored at or above your minimum. Nothing is submitted for you. <a href="/jobs?view=recommended">All recommendations</a></p>
<p id="no-queue" class="muted" hidden>Your queue is empty. <a href="/jobs">Save a job search</a> and JobPilot will fill it with good matches.</p>
<table id="queue-table" hidden><thead><tr><th scope="col">Fit</th><th scope="col">Role</th><th scope="col">Company</th><th scope="col">Status</th><th scope="col"><span class="visually-hidden">Actions</span></th></tr></thead><tbody></tbody></table>
<p id="queue-result" class="muted" role="status"></p></section>
<section id="glance" hidden><h2>At a glance</h2><dl id="summary"></dl></section>
<section id="applications" hidden><h2>Applications</h2><p id="no-applications" class="muted" hidden>No applications yet. <a href="/launch">Analyse a job</a> to start.</p>
<table id="application-table" hidden><thead><tr><th scope="col">Role</th><th scope="col">Company</th><th scope="col">Status</th><th scope="col">Updated</th></tr></thead><tbody></tbody></table></section>
<section id="fills" hidden><h2>Recent form fills</h2><table id="fill-table"><thead><tr><th scope="col">Site</th><th scope="col">Result</th><th scope="col">Updated</th><th scope="col"><span class="visually-hidden">Open</span></th></tr></thead><tbody></tbody></table></section>
<p><a href="/jobs">Find jobs</a> · <a href="/launch">Analyse a job</a> · <a href="/resume">Resume</a> · <a href="/account">Account</a> <span id="admin-link" hidden>· <a href="/api/v1/admin/audit-log">Admin audit log (JSON)</a></span></p>`;
  const script = `const statusNode=document.getElementById('status');const LABEL=${JSON.stringify(STATUS_LABEL)};
function el(tag,text,attributes){const node=document.createElement(tag);if(text)node.textContent=text;for(const name in (attributes||{}))node.setAttribute(name,attributes[name]);return node;}
const when=(value)=>value?new Date(value).toLocaleDateString():'—';
function row(cells){const tr=document.createElement('tr');for(const cell of cells){const td=document.createElement('td');if(cell instanceof Node)td.append(cell);else td.textContent=cell;tr.append(td);}return tr;}
async function load(){try{const response=await fetch('/api/v1/dashboard');const result=await response.json().catch(()=>({}));
if(response.status===401){statusNode.replaceChildren(el('a','Sign in to see your dashboard',{href:'/login?returnTo=/dashboard'}));return;}
if(!response.ok)throw new Error(result.error?.message||'Could not load the dashboard.');const data=result.data;
const list=document.getElementById('action-list');list.replaceChildren();for(const action of data.nextActions){const item=el('li','',{class:action.priority==='high'?'high':''});const link=el('a',action.title,{href:action.href});item.append(el('strong','',{}),el('p',action.detail,{class:'muted'}));item.firstChild.append(link);list.append(item);}
document.getElementById('no-actions').hidden=data.nextActions.length>0;
const limit=(value)=>value===null?'unlimited':String(value);const summary=document.getElementById('summary');summary.replaceChildren();
for(const [label,value] of [['Signed in as',data.account.email||'—'],['Plan',data.account.plan==='SELF_HOSTED'?'Self-hosted (no limits)':data.account.plan],['Form fills this month',data.account.usage.rehearsals+' of '+limit(data.account.limits.rehearsalsPerMonth)],['Drafts this month',data.account.usage.drafts+' of '+limit(data.account.limits.draftsPerMonth)],['Resume',data.resume.exists?'Version '+data.resume.version+', updated '+when(data.resume.updatedAt):'Not started'],['Saved answers',String(data.savedAnswers)],['Applications',String(data.applications.total)]])summary.append(el('dt',label),el('dd',value));
const appBody=document.querySelector('#application-table tbody');appBody.replaceChildren();for(const app of data.applications.recent)appBody.append(row([app.jobTitle,app.companyName,app.status.replaceAll('_',' ').toLowerCase(),when(app.updatedAt)]));
document.getElementById('application-table').hidden=data.applications.total===0;document.getElementById('no-applications').hidden=data.applications.total>0;
const fillBody=document.querySelector('#fill-table tbody');fillBody.replaceChildren();for(const run of data.prefill)fillBody.append(row([run.site||'—',LABEL[run.status]||run.status,when(run.updatedAt),el('a','Open',{href:'/instant-apply/sessions/'+run.sessionId})]));
const QUEUE={QUEUED:'New match',PREPARING:'Reading the job page…',READY:'Ready for your review',FAILED:'Could not read the page'};
const queueBody=document.querySelector('#queue-table tbody');queueBody.replaceChildren();
for(const item of data.queue.items){const actions=el('span');
if(item.sessionId){actions.append(el('a',item.status==='READY'?'Review':'Open',{href:'/instant-apply/sessions/'+item.sessionId}));}
else actions.append(el('a','Prepare',{href:'/jobs?view=recommended'}));
if(item.status==='READY'){const approve=el('button','Mark approved',{type:'button',class:'secondary'});approve.addEventListener('click',async()=>{approve.disabled=true;
const response=await fetch('/api/v1/queue/'+encodeURIComponent(item.jobId)+'/approve',{method:'POST'});const body=await response.json().catch(()=>({}));
document.getElementById('queue-result').textContent=response.ok?'Approved “'+item.title+'”. Submit it on the employer site, then mark it applied.':(body.error?.message||'Could not approve.');if(response.ok)load();else approve.disabled=false;});
actions.append(document.createTextNode(' '),approve);}
queueBody.append(row([item.score+'/10',item.title,item.company,QUEUE[item.status]||item.status,actions]));}
document.getElementById('queue-table').hidden=data.queue.items.length===0;document.getElementById('no-queue').hidden=data.queue.items.length>0;document.getElementById('queue').hidden=false;
document.getElementById('fills').hidden=data.prefill.length===0;document.getElementById('admin-link').hidden=data.account.role!=='ADMIN';
for(const id of ['actions','glance','applications'])document.getElementById(id).hidden=false;statusNode.textContent='';}catch(error){statusNode.textContent=error.message;}}
load();`;
  return page(body, script);
}

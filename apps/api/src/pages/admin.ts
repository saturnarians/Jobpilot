/**
 * /admin (docs/operations/admin-guide.md): read-only reports for admins, in the browser. All data comes from the
 * /api/v1/admin/* routes, which check the ADMIN role on every request; this page holds no data itself.
 * Changes (roles, suspensions, plans, deletions) stay on the server's command line on purpose.
 * The script lives in a template literal: no backslashes and no template syntax inside it.
 */
import { page } from './layout.ts';

export function renderAdminPage(): { html: string; nonce: string } {
  const body = `<div class="eyebrow">JobPilot · Admin</div><h1>Admin</h1>
<p class="muted">Read-only. Totals only: no one's CV, answers or applications. To change an account, use <code>pnpm admin</code> on the server (see <code>docs/operations/admin-guide.md</code>).</p>
<p id="state" role="status" class="muted">Loading…</p>
<nav aria-label="Sections" class="section-nav"><a href="#health">Health</a> · <a href="#queues">Queues</a> · <a href="#users">Users</a> · <a href="#matches">Matches</a> · <a href="#forms">Form filling</a> · <a href="#sources">Job sources</a> · <a href="#audit">Audit log</a></nav>

<section id="health" aria-labelledby="health-heading"><h2 id="health-heading">Health <span id="overall" class="badge"></span></h2>
<p class="muted">Checked <span id="checked">—</span>. Refreshes every minute.</p>
<table id="components"><caption class="visually-hidden">Status of each module</caption><thead><tr><th scope="col">Module</th><th scope="col">Status</th><th scope="col">Detail</th></tr></thead><tbody></tbody></table></section>

<section id="queues" aria-labelledby="queues-heading"><h2 id="queues-heading">Queues</h2>
<table id="queue-table"><caption class="visually-hidden">Work queues</caption><thead><tr><th scope="col">Queue</th><th scope="col">Waiting</th><th scope="col">Oldest waiting</th><th scope="col">Running</th><th scope="col">Stuck</th><th scope="col">Failed (24 h)</th></tr></thead><tbody></tbody></table>
<h3>Background processes</h3>
<table id="beat-table"><caption class="visually-hidden">Last heartbeat of each background process</caption><thead><tr><th scope="col">Process</th><th scope="col">Last heard from</th><th scope="col">Running since</th></tr></thead><tbody></tbody></table></section>

<section id="users" aria-labelledby="users-heading"><h2 id="users-heading">Users and retention</h2>
<dl id="user-summary" class="stats"></dl>
<table id="cohorts"><caption>Share of each signup week still active N weeks later (— = not reached yet)</caption><thead></thead><tbody></tbody></table></section>

<section id="matches" aria-labelledby="matches-heading"><h2 id="matches-heading">Matches per user, last 7 days</h2>
<p id="matches-summary"></p>
<dl id="match-stats" class="stats"></dl>
<p id="coach-summary" class="muted"></p>
<table id="match-table"><caption>Users with an active saved search, by how many jobs were queued for them</caption><thead><tr><th scope="col">Matches</th><th scope="col">Users</th></tr></thead><tbody></tbody></table></section>

<section id="forms" aria-labelledby="forms-heading"><h2 id="forms-heading">Form filling, last 30 days</h2>
<p id="forms-summary"></p>
<table id="portal-table"><caption class="visually-hidden">Form filling by portal</caption><thead><tr><th scope="col">Portal</th><th scope="col">Forms</th><th scope="col">Filled by JobPilot</th><th scope="col">Correct (reviewed)</th><th scope="col">Blocked</th></tr></thead><tbody></tbody></table></section>

<section id="sources" aria-labelledby="sources-heading"><h2 id="sources-heading">Job sources</h2>
<p id="sources-summary"></p>
<table id="source-table"><caption>Sources whose last attempt did not succeed</caption><thead><tr><th scope="col">Source</th><th scope="col">Status</th><th scope="col">Last fetched</th></tr></thead><tbody></tbody></table></section>

<section id="audit" aria-labelledby="audit-heading"><h2 id="audit-heading">Audit log</h2>
<table id="audit-table"><caption class="visually-hidden">Latest administrator actions</caption><thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">Action</th><th scope="col">Account</th><th scope="col">Details</th></tr></thead><tbody></tbody></table></section>
<p><a href="/dashboard">Back to your dashboard</a></p>`;

  const script = `const state=document.getElementById('state');
function el(tag,text,attributes){const node=document.createElement(tag);if(text!==undefined&&text!==null)node.textContent=String(text);for(const name in (attributes||{}))node.setAttribute(name,attributes[name]);return node;}
function row(cells){const tr=document.createElement('tr');cells.forEach((cell,index)=>{const td=el(index===0?'th':'td');if(index===0)td.setAttribute('scope','row');if(cell instanceof Node)td.append(cell);else td.textContent=cell===null||cell===undefined?'—':String(cell);tr.append(td);});return tr;}
const pct=(value)=>value===null||value===undefined?'—':Math.round(value*100)+'%';
const ago=(seconds)=>seconds===null||seconds===undefined?'never':seconds<90?seconds+' s ago':seconds<5400?Math.round(seconds/60)+' min ago':seconds<172800?Math.round(seconds/3600)+' h ago':Math.round(seconds/86400)+' days ago';
const duration=(seconds)=>seconds<=0?'—':seconds<90?seconds+' s':Math.round(seconds/60)+' min';
const when=(value)=>value?new Date(value).toLocaleString():'—';
const LEVEL={OK:'OK',DEGRADED:'Needs attention',DOWN:'Down',OFF:'Off'};
function badge(level){return el('span',LEVEL[level]||level,{class:'badge level-'+String(level).toLowerCase()});}
async function get(path){const response=await fetch(path);const result=await response.json().catch(()=>({}));
if(response.status===401){location.href='/login?returnTo=%2Fadmin';throw new Error('signin');}
if(response.status===403){const error=new Error('This page is for admins. Ask an admin to run: pnpm admin users role <your email> ADMIN');error.forbidden=true;throw error;}
if(!result.data)throw new Error(result.error&&result.error.message||'Could not load '+path);return result.data;}
function fill(id,rows){const body=document.querySelector('#'+id+' tbody');body.replaceChildren(...rows);}

async function loadStatus(){const report=await get('/api/v1/admin/status');
document.getElementById('overall').replaceChildren(badge(report.level));document.getElementById('checked').textContent=when(report.checkedAt);
fill('components',report.components.filter((item)=>!item.name.startsWith('queue:')).map((item)=>row([item.name,badge(item.level),item.detail])));
fill('queue-table',report.queues.map((queue)=>row([queue.name,queue.ready,duration(queue.oldestReadySeconds),queue.running,queue.stuck,queue.failed24h])));
const now=Date.parse(report.checkedAt);
fill('beat-table',report.heartbeats.length?report.heartbeats.map((beat)=>row([beat.service,ago(Math.round((now-Date.parse(beat.lastSeenAt))/1000)),when(beat.startedAt)])):[row(['No background process has reported yet','',''])]);}

async function loadRetention(){const report=await get('/api/v1/admin/retention?weeks=8');const list=document.getElementById('user-summary');list.replaceChildren();
for(const [label,value] of [['Accounts (admins not counted)',report.totalUsers],['Active today',report.active.day],['Active this week',report.active.week],['Active in 30 days',report.active.month],['Daily ÷ monthly',pct(report.active.stickiness)],['New in 7 days',report.signups.week],['New in 30 days',report.signups.month]]){list.append(el('dt',label),el('dd',value));}
const weeks=report.average.length;const head=el('tr');head.append(el('th','Signup week',{scope:'col'}),el('th','Users',{scope:'col'}));for(let n=1;n<=weeks;n++)head.append(el('th','Week '+n,{scope:'col'}));
document.querySelector('#cohorts thead').replaceChildren(head);
const average=row(['Average','',...report.average.map(pct)]);average.className='total';
fill('cohorts',[...report.cohorts.map((cohort)=>row([cohort.week,cohort.users,...cohort.retained.map(pct)])),average]);}

async function loadMatches(){const report=await get('/api/v1/admin/matches?days=7');
document.getElementById('matches-summary').textContent=report.searching?report.searching+' of '+report.users+' users have an active saved search. '+(report.notSearching?report.notSearching+' have none, so JobPilot is not looking for them.':''):'Nobody has an active saved search yet, so there are no matches to count.';
const list=document.getElementById('match-stats');list.replaceChildren();
if(report.searching){for(const [label,value] of [['Median (typical user)',report.median],['Average',report.average],['90% get at most',report.p90],['Zero matches',report.zero+' ('+pct(report.zeroShare)+')'],['Total queued',report.total]]){list.append(el('dt',label),el('dd',value));}}
const coach=report.coach;document.getElementById('coach-summary').textContent=coach?'Match coach, last 7 days: '+coach.offered+' suggestions offered, '+coach.accepted+' applied, '+coach.dismissed+' declined, '+coach.pending+' waiting'+(coach.expired?', '+coach.expired+' expired':'')+'.':'';
fill('match-table',report.distribution.map((bucket)=>row([bucket.range,bucket.users])));}

async function loadAccuracy(){const report=await get('/api/v1/admin/accuracy?days=30');const total=report.total;
document.getElementById('forms-summary').textContent=total.runs?report.users+' people filled '+total.runs+' forms. JobPilot filled '+pct(total.coverage)+' of the fields that needed an answer; '+pct(total.accuracy)+' of reviewed fills were correct.':'No forms filled in the last 30 days.';
fill('portal-table',report.byPortal.map((portal)=>row([portal.name,portal.runs,pct(portal.coverage),pct(portal.accuracy),portal.blocked])));}

async function loadSources(){const sources=await get('/api/v1/admin/job-sources/health');const enabled=sources.filter((source)=>source.enabled);
const failing=enabled.filter((source)=>source.status&&!['OK','NOT_MODIFIED','QUOTA_EXCEEDED'].includes(source.status));
document.getElementById('sources-summary').textContent=enabled.length+' sources enabled, '+failing.length+' not succeeding on their last attempt.';
fill('source-table',failing.length?failing.slice(0,50).map((source)=>row([source.name,source.status,when(source.lastFetchedAt)])):[row(['All enabled sources are succeeding','',''])]);}

async function loadAudit(){const entries=await get('/api/v1/admin/audit-log?limit=50');
fill('audit-table',entries.length?entries.map((entry)=>row([when(entry.createdAt),entry.actor,entry.action,entry.targetUserId?entry.targetUserId.slice(0,8):'—',Object.entries(entry.details||{}).map(([key,value])=>key+': '+value).join(', ')])):[row(['No admin actions yet','','','',''])]);}

async function loadAll(){const results=await Promise.allSettled([loadStatus(),loadRetention(),loadMatches(),loadAccuracy(),loadSources(),loadAudit()]);
const forbidden=results.find((result)=>result.status==='rejected'&&result.reason&&result.reason.forbidden);
if(forbidden){state.textContent=forbidden.reason.message;document.querySelectorAll('section,nav.section-nav').forEach((node)=>{node.hidden=true;});return;}
const failed=results.filter((result)=>result.status==='rejected'&&result.reason.message!=='signin');
state.textContent=failed.length?'Some reports could not load: '+failed.map((result)=>result.reason.message).join('; '):'';}
loadAll();setInterval(()=>{loadStatus().catch(()=>{});},60000);`;
  return page(body, script, 'Admin');
}

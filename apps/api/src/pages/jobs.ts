/** Jobs page: browse jobs collected from the registered sources, check fit, save, and start an application. */
import { page } from './layout.ts';

export function renderJobsPage(): { html: string; nonce: string } {
  const body = `<div class="eyebrow">JobPilot · Jobs</div><h1>Find jobs</h1>
<p>Open roles collected from company career pages and public job APIs. Each job links to where it was published.</p>
<form id="search" class="filters" role="search">
<label for="query">Role, skill or company</label><input id="query" name="query" type="search" maxlength="100" placeholder="e.g. backend engineer, TypeScript, Stripe">
<label for="location">Location</label><input id="location" name="location" type="search" maxlength="100" placeholder="e.g. Lagos, EMEA, Worldwide">
<label class="check"><input id="remote" type="checkbox"> Remote only</label>
<button type="submit">Search</button></form>
<div id="status" role="status" aria-live="polite">Loading…</div>
<ol id="results" class="cards jobs"></ol>
<p><button id="more" type="button" hidden>Show more</button></p>
<p class="muted"><a href="/dashboard">Dashboard</a> · <a href="/resume">Resume</a> · <a href="/launch">Paste a job link instead</a></p>`;
  const script = `const PAGE=20;let offset=0;let total=0;const list=document.getElementById('results');const status=document.getElementById('status');const more=document.getElementById('more');
function el(tag,text,attributes){const node=document.createElement(tag);if(text)node.textContent=text;for(const name in (attributes||{}))node.setAttribute(name,attributes[name]);return node;}
const MODE={REMOTE:'Remote',HYBRID:'Hybrid',ONSITE:'On-site',UNKNOWN:''};
function ago(value){if(!value)return '';const days=Math.floor((Date.now()-Date.parse(value))/86400000);return days<=0?'today':days===1?'1 day ago':days<60?days+' days ago':new Date(value).toLocaleDateString();}
function safeHttps(value){try{const url=new URL(value);return url.protocol==='https:'?url.href:null;}catch{return null;}}
async function api(path,options){const response=await fetch(path,options);const result=await response.json().catch(()=>({}));if(response.status===401){const error=new Error('signin');error.signin=true;throw error;}if(!response.ok)throw new Error(result.error?.message||'Request failed.');return result;}
function card(job){const item=el('li');item.dataset.jobId=job.id;
const title=el('h2',job.title,{class:'job-title'});const meta=el('p',[job.company,job.location,MODE[job.workMode],ago(job.postedAt||job.firstSeenAt)].filter(Boolean).join(' · '),{class:'muted'});
const source=safeHttps(job.sourceUrl);const credit=el('p','',{class:'muted attribution'});
if(source){const link=el('a',job.attribution||job.sourceName||'Original posting',{href:source,target:'_blank',rel:'noopener noreferrer'});credit.append(link);}else credit.textContent=job.attribution||'';
item.append(title,meta,credit);
if(job.description){const details=el('details');details.append(el('summary','Description'),el('pre',job.description.slice(0,4000)+(job.description.length>4000?'…':'')));item.append(details);}
const actions=el('p','',{class:'actions'});const fit=el('button','Check fit',{type:'button'});const save=el('button','Save',{type:'button'});const prepare=el('button','Prepare application',{type:'button','aria-describedby':'prepare-note-'+job.id});
const note=el('span','',{class:'muted',id:'prepare-note-'+job.id});const result=el('p','',{class:'muted',role:'status'});
fit.addEventListener('click',async()=>{fit.disabled=true;try{const {data}=await api('/api/v1/jobs/'+encodeURIComponent(job.id)+'/match',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
const BAND={STRONG:'Strong fit',POSSIBLE:'Possible fit',LOW:'Low fit'};const missing=(data.missingTerms||[]).slice(0,5).join(', ');
result.textContent=(BAND[data.band]||'Fit')+' · '+Math.round(data.score)+'/100'+(missing?' · not in your profile: '+missing:'')+(data.reasons&&data.reasons[0]?' · '+data.reasons[0]:'');}
catch(error){result.textContent=error.signin?'Sign in to check fit.':error.message;}finally{fit.disabled=false;}});
save.addEventListener('click',async()=>{save.disabled=true;try{await api('/api/v1/jobs/'+encodeURIComponent(job.id)+'/save',{method:'POST'});save.textContent='Saved';}catch(error){save.disabled=false;result.textContent=error.signin?'Sign in to save jobs.':error.message;}});
prepare.addEventListener('click',async()=>{const apply=safeHttps(job.applyUrl);if(!apply){result.textContent='This job has no usable application link.';return;}
if(prepare.dataset.confirm!=='1'){prepare.dataset.confirm='1';prepare.textContent='I agree, prepare';note.textContent=' I agree that JobPilot may retrieve and extract this public job page for my review.';return;}
prepare.disabled=true;result.textContent='Reading the job page…';
try{const {data}=await api('/api/v1/instant-apply/intakes',{method:'POST',headers:{'content-type':'application/json','idempotency-key':crypto.randomUUID()},body:JSON.stringify({sourceUrl:apply,consent:{processJobPage:true,policyVersion:'1'}})});
location.assign('/instant-apply/sessions/'+encodeURIComponent(data.sessionId));}catch(error){prepare.disabled=false;result.textContent=error.signin?'Sign in to prepare applications.':error.message;}});
note.textContent=' Nothing is submitted; you review everything first.';
actions.append(fit,save,prepare,note);item.append(actions,result);return item;}
async function load(reset){if(reset){offset=0;list.replaceChildren();}status.textContent='Loading…';more.hidden=true;
const params=new URLSearchParams({limit:String(PAGE),offset:String(offset)});const query=document.getElementById('query').value.trim();const where=document.getElementById('location').value.trim();
if(query)params.set('query',query);if(where)params.set('location',where);if(document.getElementById('remote').checked)params.set('workMode','REMOTE');
history.replaceState(null,'','/jobs'+(params.toString()?'?'+[...params].filter(([key])=>key!=='limit'&&key!=='offset').map(([k,v])=>k+'='+encodeURIComponent(v)).join('&'):''));
try{const result=await api('/api/v1/jobs?'+params);total=result.pagination.total;for(const job of result.data)list.append(card(job));offset+=result.data.length;
status.textContent=total===0?'No jobs match yet. Try fewer words, or check back after the next collection run.':'Showing '+offset+' of '+total.toLocaleString()+' jobs';more.hidden=!result.pagination.hasMore;}
catch(error){if(error.signin){status.replaceChildren(el('a','Sign in to browse jobs',{href:'/login?returnTo=%2Fjobs'}));}else status.textContent=error.message;}}
const initial=new URLSearchParams(location.search);document.getElementById('query').value=initial.get('query')||'';document.getElementById('location').value=initial.get('location')||'';document.getElementById('remote').checked=initial.get('workMode')==='REMOTE';
document.getElementById('search').addEventListener('submit',(event)=>{event.preventDefault();load(true);});more.addEventListener('click',()=>load(false));load(true);`;
  return page(body, script);
}

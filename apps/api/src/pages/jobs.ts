/**
 * Jobs page: browse jobs collected from the registered sources, check fit, save, and start an application.
 * The "Recommended for you" view lists jobs scored 1-10 against the user's resume (docs/features/recommendations.md).
 */
import { page } from './layout.ts';

export function renderJobsPage(): { html: string; nonce: string } {
  const body = `<div class="eyebrow">JobPilot · Jobs</div><h1>Find jobs</h1>
<p>Open roles collected from company career pages and public job APIs. Each job links to where it was published.</p>
<p><a href="/jobs/chat">Describe the job you want in a chat instead</a></p>
<div class="views" role="group" aria-label="Which jobs to show"><button id="view-all" type="button" aria-pressed="true">All jobs</button><button id="view-recs" type="button" aria-pressed="false">Recommended for you</button></div>
<section id="all">
<form id="search" class="filters" role="search">
<label for="query">Role, skill or company</label><input id="query" name="query" type="search" maxlength="100" placeholder="e.g. backend engineer, TypeScript, Stripe">
<label for="location">Location</label><input id="location" name="location" type="search" maxlength="100" placeholder="e.g. Lagos, EMEA, Worldwide">
<label class="check"><input id="remote" type="checkbox"> Remote only</label>
<button type="submit">Search</button></form>
<div id="status" role="status" aria-live="polite">Loading…</div>
<ol id="results" class="cards jobs"></ol>
<p><button id="more" type="button" hidden>Show more</button></p>
<p id="ai-today" class="muted" role="status" hidden></p>
<p><button id="score-ai" type="button" class="secondary" hidden>Score these with AI</button> <span id="score-ai-status" class="muted" role="status"></span></p>
<p><button id="save-open" type="button" class="secondary">Save this search</button></p>
<div id="save-panel" class="save-search" hidden>
<label for="save-name">Name</label><input id="save-name" maxlength="100" placeholder="e.g. Remote backend roles">
<label for="save-min">Recommend jobs scoring at least</label><select id="save-min"></select>
<p class="muted">JobPilot scores new matches against your resume every few hours and adds the best to your queue. Nothing is ever submitted for you.</p>
<button id="save-confirm" type="button">Save search</button> <span id="save-result" class="muted" role="status"></span></div>
</section>
<section id="recs" hidden>
<label for="min">Show jobs scoring at least</label><select id="min"></select>
<p class="actions"><button id="refresh" type="button">Score new jobs now</button></p>
<p id="recs-status" class="muted" role="status" aria-live="polite"></p>
<ol id="recs-list" class="cards jobs"></ol>
<h2>Saved searches</h2><ul id="searches" class="searches"></ul>
<p class="muted">Scores marked <span class="score estimate">est.</span> come from matching words only, used when no AI model is set up or today's AI scoring limit is reached. Estimates never enter your queue while AI scoring is available.</p>
</section>
<p class="muted"><a href="/dashboard">Dashboard</a> · <a href="/resume">Resume</a> · <a href="/launch">Paste a job link instead</a></p>`;
  const script = `const PAGE=20;let offset=0;let total=0;const list=document.getElementById('results');const status=document.getElementById('status');const more=document.getElementById('more');
function el(tag,text,attributes){const node=document.createElement(tag);if(text)node.textContent=text;for(const name in (attributes||{}))node.setAttribute(name,attributes[name]);return node;}
const MODE={REMOTE:'Remote',HYBRID:'Hybrid',ONSITE:'On-site',UNKNOWN:''};
function ago(value){if(!value)return '';const days=Math.floor((Date.now()-Date.parse(value))/86400000);return days<=0?'today':days===1?'1 day ago':days<60?days+' days ago':new Date(value).toLocaleDateString();}
function safeHttps(value){try{const url=new URL(value);return url.protocol==='https:'?url.href:null;}catch{return null;}}
async function api(path,options){const response=await fetch(path,options);const result=await response.json().catch(()=>({}));if(response.status===401){const error=new Error('signin');error.signin=true;throw error;}if(!response.ok)throw new Error(result.error?.message||'Request failed.');return result;}
const CONSENT={processJobPage:true,policyVersion:'1'};
// Two clicks: the first shows the exact consent statement, the second agrees to it.
function wirePrepare(job,prepare,note,result,queued){note.textContent=' Nothing is submitted; you review everything first.';
prepare.addEventListener('click',async()=>{const apply=safeHttps(job.applyUrl);if(!apply&&!queued){result.textContent='This job has no usable application link.';return;}
if(prepare.dataset.confirm!=='1'){prepare.dataset.confirm='1';prepare.textContent='I agree, prepare';note.textContent=' I agree that JobPilot may retrieve and extract this public job page for my review.';return;}
prepare.disabled=true;result.textContent='Reading the job page…';
try{const {data}=queued
?await api('/api/v1/queue/'+encodeURIComponent(job.id)+'/prepare',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({consent:CONSENT})})
:await api('/api/v1/instant-apply/intakes',{method:'POST',headers:{'content-type':'application/json','idempotency-key':crypto.randomUUID()},body:JSON.stringify({sourceUrl:apply,consent:CONSENT})});
location.assign('/instant-apply/sessions/'+encodeURIComponent(data.sessionId));}catch(error){prepare.disabled=false;result.textContent=error.signin?'Sign in to prepare applications.':error.message;}});}
// Pay as published: "USD 120K–150K / year". Text-read ranges say so, because they are an interpretation.
const PER={YEAR:'year',MONTH:'month',WEEK:'week',DAY:'day',HOUR:'hour'};
function formatPay(job){if(job.payMin==null&&job.payMax==null)return null;
const money=(value)=>{try{return new Intl.NumberFormat(undefined,{notation:value>=10000?'compact':'standard',maximumFractionDigits:value>=10000?1:2}).format(value);}catch{return String(value);}};
const range=job.payMin===job.payMax?money(job.payMin):money(job.payMin)+'–'+money(job.payMax);
return (job.payCurrency?job.payCurrency+' ':'')+range+(job.payPeriod?' / '+PER[job.payPeriod]:'');}
function fitBadge(fit){const estimate=fit.method!=='AI';const badge=el('span',fit.score+'/10'+(estimate?' est.':''),{class:'score'+(estimate?' estimate':''),
title:(estimate?'Estimate from matching words in your resume. ':'Scored by AI against your resume. ')+(fit.reasons&&fit.reasons[0]?fit.reasons[0]:'')});return badge;}
function card(job){const item=el('li');item.dataset.jobId=job.id;
const title=el('h2','',{class:'job-title'});if(job.fit)title.append(fitBadge(job.fit));title.append(document.createTextNode(job.title));
const meta=el('p',[job.company,job.location,MODE[job.workMode],ago(job.postedAt||job.firstSeenAt)].filter(Boolean).join(' · '),{class:'muted'});
const pay=formatPay(job);const payLine=pay?el('p','',{class:'pay'}):null;
if(payLine){payLine.append(el('strong',pay));if(job.paySource==='TEXT')payLine.append(el('span',' · read from the description',{class:'muted'}));}
const source=safeHttps(job.sourceUrl);const credit=el('p','',{class:'muted attribution'});
if(source){const link=el('a',job.attribution||job.sourceName||'Original posting',{href:source,target:'_blank',rel:'noopener noreferrer'});credit.append(link);}else credit.textContent=job.attribution||'';
item.append(title,meta);if(payLine)item.append(payLine);item.append(credit);
if(job.description){const details=el('details');details.append(el('summary','Description'),el('pre',job.description.slice(0,4000)+(job.description.length>4000?'…':'')));item.append(details);}
const actions=el('p','',{class:'actions'});const fit=el('button','Check fit',{type:'button'});const save=el('button','Save',{type:'button'});const prepare=el('button','Prepare application',{type:'button','aria-describedby':'prepare-note-'+job.id});
const note=el('span','',{class:'muted',id:'prepare-note-'+job.id});const result=el('p','',{class:'muted',role:'status'});
fit.addEventListener('click',async()=>{fit.disabled=true;try{const {data}=await api('/api/v1/jobs/'+encodeURIComponent(job.id)+'/match',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
const BAND={STRONG:'Strong fit',POSSIBLE:'Possible fit',LOW:'Low fit'};const missing=(data.missingTerms||[]).slice(0,5).join(', ');
result.textContent=(BAND[data.band]||'Fit')+' · '+Math.round(data.score)+'/100'+(missing?' · not in your profile: '+missing:'')+(data.reasons&&data.reasons[0]?' · '+data.reasons[0]:'');}
catch(error){result.textContent=error.signin?'Sign in to check fit.':error.message;}finally{fit.disabled=false;}});
save.addEventListener('click',async()=>{save.disabled=true;try{await api('/api/v1/jobs/'+encodeURIComponent(job.id)+'/save',{method:'POST'});save.textContent='Saved';}catch(error){save.disabled=false;result.textContent=error.signin?'Sign in to save jobs.':error.message;}});
wirePrepare(job,prepare,note,result,false);
actions.append(fit,save,prepare,note);item.append(actions,result);return item;}
async function load(reset){if(reset){offset=0;list.replaceChildren();}status.textContent='Loading…';more.hidden=true;
const params=new URLSearchParams({limit:String(PAGE),offset:String(offset)});const query=document.getElementById('query').value.trim();const where=document.getElementById('location').value.trim();
if(query)params.set('query',query);if(where)params.set('location',where);if(document.getElementById('remote').checked)params.set('workMode','REMOTE');
history.replaceState(null,'','/jobs'+(params.toString()?'?'+[...params].filter(([key])=>key!=='limit'&&key!=='offset').map(([k,v])=>k+'='+encodeURIComponent(v)).join('&'):''));
try{const result=await api('/api/v1/jobs?'+params);total=result.pagination.total;for(const job of result.data)list.append(card(job));offset+=result.data.length;
status.textContent=total===0?'No jobs match yet. Try fewer words, or check back after the next collection run.':'Showing '+offset+' of '+total.toLocaleString()+(result.pagination.totalIsLowerBound?'+':'')+' jobs'
+(result.fitStatus==='NO_PROFILE'?'. Add your resume to see how well each job fits you.':'');more.hidden=!result.pagination.hasMore;
document.getElementById('score-ai').hidden=result.fitStatus!=='OK'||!list.querySelector('.score.estimate')||(result.aiToday&&result.aiToday!=='OK');showAiToday(result.aiToday);}
catch(error){if(error.signin){status.replaceChildren(el('a','Sign in to browse jobs',{href:'/login?returnTo=%2Fjobs'}));}else status.textContent=error.message;}}
const initial=new URLSearchParams(location.search);document.getElementById('query').value=initial.get('query')||'';document.getElementById('location').value=initial.get('location')||'';document.getElementById('remote').checked=initial.get('workMode')==='REMOTE';
// Replace word-match estimates on the listed jobs with AI scores (counts toward the daily AI scoring limit).
document.getElementById('score-ai').addEventListener('click',async()=>{const button=document.getElementById('score-ai');const note=document.getElementById('score-ai-status');
const ids=[...list.querySelectorAll('li')].filter((item)=>item.querySelector('.score.estimate')).map((item)=>item.dataset.jobId).slice(0,50);if(!ids.length)return;
button.disabled=true;note.textContent='Scoring '+ids.length+' jobs against your resume…';
try{const {data}=await api('/api/v1/recommendations/score',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jobIds:ids})});
for(const [id,fit] of Object.entries(data.scores)){const item=list.querySelector('li[data-job-id="'+CSS.escape(id)+'"]');const old=item&&item.querySelector('.score');if(old)old.replaceWith(fitBadge(fit));}
note.textContent=data.aiScored+' scored by AI.'+(data.aiStoppedBecause?' '+(STOPPED[data.aiStoppedBecause]||''):'');button.hidden=!list.querySelector('.score.estimate');}
catch(error){note.textContent=error.message;}finally{button.disabled=false;}});
document.getElementById('search').addEventListener('submit',(event)=>{event.preventDefault();load(true);});more.addEventListener('click',()=>load(false));
for(const id of ['min','save-min'])for(let score=10;score>=1;score--)document.getElementById(id).append(el('option',score+(score===10?'':' or more'),{value:String(score)}));
document.getElementById('min').value='7';document.getElementById('save-min').value='7';
const VIEWS={all:document.getElementById('all'),recs:document.getElementById('recs')};
function show(view){for(const name in VIEWS){VIEWS[name].hidden=name!==view;document.getElementById('view-'+name).setAttribute('aria-pressed',String(name===view));}
if(view==='recs'){history.replaceState(null,'','/jobs?view=recommended');loadRecs();loadSearches();}else load(true);}
document.getElementById('view-all').addEventListener('click',()=>show('all'));document.getElementById('view-recs').addEventListener('click',()=>show('recs'));
// Save this search
const savePanel=document.getElementById('save-panel');const saveResult=document.getElementById('save-result');
document.getElementById('save-open').addEventListener('click',()=>{savePanel.hidden=!savePanel.hidden;if(!savePanel.hidden){const name=document.getElementById('save-name');
if(!name.value)name.value=[document.getElementById('query').value.trim(),document.getElementById('location').value.trim(),document.getElementById('remote').checked?'remote':''].filter(Boolean).join(', ').slice(0,100);name.focus();}});
document.getElementById('save-confirm').addEventListener('click',async()=>{const button=document.getElementById('save-confirm');button.disabled=true;saveResult.textContent='';
try{await api('/api/v1/saved-searches',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:document.getElementById('save-name').value,
query:document.getElementById('query').value.trim(),location:document.getElementById('location').value.trim(),workMode:document.getElementById('remote').checked?'REMOTE':'',minScore:Number(document.getElementById('save-min').value)})});
saveResult.replaceChildren('Saved. ',el('a','See recommendations',{href:'/jobs?view=recommended'}));}
catch(error){saveResult.textContent=error.signin?'Sign in to save searches.':error.message;}finally{button.disabled=false;}});
// Recommended for you
const recsList=document.getElementById('recs-list');const recsStatus=document.getElementById('recs-status');
const QUEUE={QUEUED:'In your queue',PREPARING:'Preparing',READY:'Ready for your review',APPROVED:'Approved',FAILED:'Preparation failed, you can retry'};
function recCard(job){const item=el('li');item.dataset.jobId=job.id;
const estimate=job.method!=='AI';const badge=el('span',job.score+'/10'+(estimate?' est.':''),{class:'score'+(estimate?' estimate':''),title:estimate?'Estimate from matching words':'Scored by '+(job.model||'AI')});
const title=el('h2','',{class:'job-title'});title.append(badge,document.createTextNode(job.title));
const meta=el('p',[job.company,job.location,MODE[job.workMode],ago(job.postedAt)].filter(Boolean).join(' · '),{class:'muted'});item.append(title,meta);
if(job.reasons&&job.reasons.length)item.append(el('p',job.reasons.join(' ')));
if(job.missing&&job.missing.length)item.append(el('p','Not shown in your profile: '+job.missing.join(', '),{class:'muted'}));
const source=safeHttps(job.sourceUrl);if(source){const credit=el('p','',{class:'muted attribution'});credit.append(el('a',job.attribution||job.sourceName||'Original posting',{href:source,target:'_blank',rel:'noopener noreferrer'}));item.append(credit);}
const actions=el('p','',{class:'actions'});const result=el('p','',{class:'muted',role:'status'});
const queued=job.queueStatus==='QUEUED'||job.queueStatus==='FAILED';
if(job.queueStatus&&!queued){actions.append(el('span',QUEUE[job.queueStatus]||job.queueStatus,{class:'muted'}),document.createTextNode(' · '),el('a','Open dashboard',{href:'/dashboard'}));}
else{const prepare=el('button','Prepare application',{type:'button','aria-describedby':'rec-note-'+job.id});const note=el('span','',{class:'muted',id:'rec-note-'+job.id});
wirePrepare(job,prepare,note,result,queued);actions.append(prepare);
const dismiss=el('button','Not for me',{type:'button',class:'secondary'});
dismiss.addEventListener('click',async()=>{dismiss.disabled=true;try{await api('/api/v1/queue/'+encodeURIComponent(job.id)+'/dismiss',{method:'POST'});item.remove();}catch(error){dismiss.disabled=false;result.textContent=error.message;}});
actions.append(dismiss,note);if(job.queueStatus)actions.prepend(el('span',QUEUE[job.queueStatus]+' · ',{class:'muted'}));}
item.append(actions,result);return item;}
async function loadRecs(){recsList.replaceChildren();recsStatus.textContent='Loading…';
try{const result=await api('/api/v1/recommendations?limit=50&minScore='+document.getElementById('min').value);for(const job of result.data)recsList.append(recCard(job));showAiToday(result.aiToday);
recsStatus.textContent=result.pagination.total===0?'No scored jobs at this level yet. Save a search under All jobs, then score new jobs.':'Showing '+result.data.length+' of '+result.pagination.total+' recommended jobs, best first.';}
catch(error){if(error.signin)recsStatus.replaceChildren(el('a','Sign in to see recommendations',{href:'/login?returnTo=%2Fjobs%3Fview%3Drecommended'}));else recsStatus.textContent=error.message;}}
document.getElementById('min').addEventListener('change',loadRecs);
// Why AI is paused for this user today (docs/operations/ai-budget.md). Both reset at midnight UTC.
const AI_TODAY={USER_LIMIT:'You have used your AI allowance for today, so scores marked est. are word-match estimates and drafts use templates. It resets at midnight UTC.',
DAILY_LIMIT:'JobPilot’s AI is at its daily limit, so scores marked est. are word-match estimates and drafts use templates. It resets at midnight UTC.'};
function showAiToday(value){const note=document.getElementById('ai-today');note.textContent=AI_TODAY[value]||'';note.hidden=!AI_TODAY[value];}
const STOPPED={PROFILE_EMPTY:'Add your resume first, so there is something to compare jobs against.',DAILY_CAP:'Today’s AI scoring limit is reached; the rest are estimates until midnight UTC.',
USER_SHARE:'You have used your AI allowance for today; the rest are estimates until midnight UTC.',
GLOBAL_BUDGET:'JobPilot’s AI is at its daily limit; the rest are estimates until midnight UTC.',TIMEOUT:'The AI model was too slow; the rest are estimates.',PROVIDER_ERROR:'The AI model is unavailable; the rest are estimates.'};
document.getElementById('refresh').addEventListener('click',async()=>{const button=document.getElementById('refresh');button.disabled=true;recsStatus.textContent='Scoring jobs against your resume… this can take a minute.';
try{const {data}=await api('/api/v1/recommendations/refresh',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
if(!data.searches){recsStatus.textContent='Save a search first: switch to All jobs, search, then choose Save this search.';return;}
await loadRecs();recsStatus.textContent='Checked '+data.candidates+' jobs ('+data.aiScored+' scored by AI, '+data.rulesScored+' estimated, '+data.reused+' unchanged). '+data.queued+' added to your queue.'+(data.aiStoppedBecause?' '+(STOPPED[data.aiStoppedBecause]||''):'');}
catch(error){recsStatus.textContent=error.message;}finally{button.disabled=false;}});
let pipelineInfo=null;let profiles=null;
async function pipelineContext(){if(!pipelineInfo)pipelineInfo=(await api('/api/v1/pipeline')).data;if(!profiles)profiles=(await api('/api/v1/candidate-profiles')).data;return {info:pipelineInfo,profiles};}
// Automation for one search: each step is off until the user ticks it and agrees to the statement shown beside it.
function automationPanel(search,context){const panel=el('details');panel.append(el('summary','Automate'+(search.autoPrepare?' (on)':'')));
const prepareId='auto-prepare-'+search.id,fillId='auto-fill-'+search.id,profileId='auto-profile-'+search.id;
const prepareLabel=el('label','',{class:'check',for:prepareId});const prepare=el('input','',{type:'checkbox',id:prepareId});prepare.checked=search.autoPrepare;
prepareLabel.append(prepare,document.createTextNode(' Prepare matches automatically'));
const prepareConsent=el('p',context.info.consent.prepare,{class:'muted'});
const fillLabel=el('label','',{class:'check',for:fillId});const fill=el('input','',{type:'checkbox',id:fillId});fill.checked=search.autoFill;
fillLabel.append(fill,document.createTextNode(' Also fill supported forms (never submits)'));
const fillConsent=el('p',context.info.consent.fill,{class:'muted'});
const portals=context.info.fillPortals.length?'Forms this server can fill: '+context.info.fillPortals.join(', ')+'. Other jobs stop at Ready for you.':'Form filling is not enabled on this server; jobs stop at Ready for you.';
const profileLabel=el('label','Profile whose facts fill the forms',{for:profileId});const profile=el('select','',{id:profileId});
profile.append(el('option','Choose a profile',{value:''}));for(const item of context.profiles)profile.append(el('option',item.name,{value:item.id}));profile.value=search.candidateProfileId||'';
const caps=el('p','Daily limits: '+context.info.caps.preparePerDay+' prepared, '+context.info.caps.fillPerDay+' forms filled. Used today: '+context.info.today.prepared+' and '+context.info.today.fills+'.',{class:'muted'});
const save=el('button','Save automation',{type:'button'});const result=el('span','',{class:'muted',role:'status'});
function sync(){fill.disabled=!prepare.checked;if(!prepare.checked)fill.checked=false;prepareConsent.hidden=!prepare.checked||search.autoPrepare;fillConsent.hidden=!fill.checked||search.autoFill;
profileLabel.hidden=profile.hidden=!fill.checked;}
prepare.addEventListener('change',sync);fill.addEventListener('change',sync);sync();
if(!context.profiles.length)fillLabel.append(document.createTextNode(' — create a candidate profile first'));
save.addEventListener('click',async()=>{save.disabled=true;result.textContent='';
const consent={version:context.info.consent.version,prepare:prepare.checked&&!search.autoPrepare?true:undefined,fill:fill.checked&&!search.autoFill?true:undefined};
try{await api('/api/v1/saved-searches/'+search.id+'/automation',{method:'PUT',headers:{'content-type':'application/json'},
body:JSON.stringify({autoPrepare:prepare.checked,autoFill:fill.checked,candidateProfileId:fill.checked?(profile.value||null):undefined,consent})});
pipelineInfo=null;loadSearches();}catch(error){result.textContent=error.message;save.disabled=false;}});
panel.append(prepareLabel,prepareConsent,fillLabel,fillConsent,el('p',portals,{class:'muted'}),profileLabel,profile,caps,save,result);return panel;}
async function loadSearches(){const list=document.getElementById('searches');list.replaceChildren();
try{const {data}=await api('/api/v1/saved-searches');if(!data.length){list.append(el('li','None yet.',{class:'muted'}));return;}
const context=await pipelineContext().catch(()=>null);
for(const search of data){const item=el('li');const text=el('span');
const flags=[search.active?'':'paused',search.autoPrepare?'auto-prepare':'',search.autoFill?'auto-fill':''].filter(Boolean).join(', ');
text.append(el('strong',search.name),document.createTextNode(' · '+[search.query,search.location,MODE[search.workMode],search.minPay&&search.payCurrency?search.payCurrency+' '+Math.round(search.minPay/1000)+'K+/yr':'',(search.exclude||[]).length?'not '+search.exclude.join(', '):''].filter(Boolean).join(', ')+' · '+search.minScore+'+'+(flags?' · '+flags:'')));
const toggle=el('button',search.active?'Pause':'Resume',{type:'button',class:'secondary'});const remove=el('button','Delete',{type:'button',class:'secondary'});
toggle.addEventListener('click',async()=>{toggle.disabled=true;try{await api('/api/v1/saved-searches/'+search.id,{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({active:!search.active})});loadSearches();}catch(error){toggle.disabled=false;recsStatus.textContent=error.message;}});
remove.addEventListener('click',async()=>{if(remove.dataset.confirm!=='1'){remove.dataset.confirm='1';remove.textContent='Confirm delete';return;}remove.disabled=true;try{await api('/api/v1/saved-searches/'+search.id,{method:'DELETE'});loadSearches();}catch(error){remove.disabled=false;recsStatus.textContent=error.message;}});
const buttons=el('span');buttons.append(toggle,document.createTextNode(' '),remove);item.append(text,buttons);if(context)item.append(automationPanel(search,context));list.append(item);}}
catch(error){if(!error.signin)list.append(el('li',error.message,{class:'muted'}));}}
if(initial.get('view')==='recommended')show('recs');else load(true);`;
  return page(body, script);
}

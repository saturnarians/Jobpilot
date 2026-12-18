/** Structured resume editor page. */
import { page } from './layout.ts';

/** Structured resume editor (JSON Resume). All data is loaded and saved through the authenticated API. */
export function renderResumePage(): { html: string; nonce: string } {
  const body = `<div class="eyebrow">JobPilot · Resume</div><h1>Your structured resume</h1>
<p class="muted">JobPilot fills forms and tailors answers from this resume and your confirmed facts. It never stores your logins for job sites.</p>
<div id="status" role="status" aria-live="polite">Loading…</div>
<form id="resume-form" hidden>
<h2>Basics</h2>
<label for="b-name">Full name</label><input id="b-name" maxlength="200" autocomplete="name">
<label for="b-label">Headline</label><input id="b-label" maxlength="200" placeholder="e.g. Backend Engineer">
<label for="b-email">Email</label><input id="b-email" type="email" maxlength="200" autocomplete="email">
<label for="b-phone">Phone</label><input id="b-phone" maxlength="40" autocomplete="tel">
<label for="b-city">City</label><input id="b-city" maxlength="200" autocomplete="address-level2">
<label for="b-country">Country code</label><input id="b-country" maxlength="2" placeholder="NG">
<label for="b-linkedin">LinkedIn URL</label><input id="b-linkedin" type="url" maxlength="1000">
<label for="b-github">GitHub URL</label><input id="b-github" type="url" maxlength="1000">
<label for="b-url">Website</label><input id="b-url" type="url" maxlength="1000">
<label for="b-summary">Summary</label><textarea id="b-summary" rows="4" maxlength="4000"></textarea>
<h2>Work history</h2><div id="work"></div><button id="add-work" type="button">Add a job</button>
<h2>Education</h2><div id="education"></div><button id="add-education" type="button">Add education</button>
<h2 id="skills-heading">Skills</h2><p class="muted" id="skills-hint">One per line, e.g. <code>Backend: TypeScript, Postgres</code></p><textarea id="skills" rows="5" maxlength="8000" aria-labelledby="skills-heading" aria-describedby="skills-hint"></textarea>
<p><button id="save" type="submit">Save resume</button> <a id="download" class="button" href="/api/v1/resume/export" download>Download JSON</a></p>
</form>
<section id="cv-files" aria-labelledby="cv-files-heading"><h2 id="cv-files-heading">Your CV files</h2>
<p class="muted" id="cv-files-hint">Upload your CV as a PDF, Word (.docx) or older Word (.doc) file, up to 5 MB. Word files are turned into a PDF, and the PDF is what JobPilot attaches to your applications, so the layout looks the same on every job site. Files are scanned for viruses first.</p>
<label for="cv-file">CV file</label><input id="cv-file" type="file" accept=".pdf,.docx,.doc,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword" aria-describedby="cv-files-hint">
<p><button id="cv-upload" type="button">Upload CV</button></p>
<p id="cv-status" role="status" aria-live="polite"></p>
<ul id="cv-list"></ul>
<section id="cv-import" hidden aria-labelledby="cv-import-heading"><h3 id="cv-import-heading">Fill your resume from <span id="cv-import-name"></span></h3>
<p class="muted" id="cv-import-how">JobPilot read your CV with simple rules (no AI, nothing leaves this server). Check each section: CVs with columns, tables or icons are read less reliably. Nothing is saved until you press Apply.</p>
<p id="cv-import-ai" hidden><button id="cv-import-ai-button" type="button" class="secondary" aria-describedby="cv-import-ai-note">Read it again with AI</button> <span id="cv-import-ai-note" class="muted">Sends your CV's text to your AI provider to read it. Only text found in your CV is kept.</span></p>
<p id="cv-import-warning" role="note" hidden></p>
<details id="cv-import-left" hidden><summary>Lines not imported</summary><p class="muted">Copy anything you need into the editor after applying.</p><ul id="cv-import-left-list"></ul></details>
<div id="cv-import-sections"></div>
<p><button id="cv-import-apply" type="button">Apply to my resume</button> <button id="cv-import-cancel" type="button" class="secondary">Cancel</button></p></section></section>
<details><summary>Import JSON Resume</summary><p class="muted">Paste a JSON Resume document (jsonresume.org). It replaces the form above; save to keep it.</p>
<textarea id="import-json" rows="8" maxlength="200000"></textarea><button id="import" type="button">Load into the form</button></details>
<p><a href="/dashboard">Dashboard</a> · <a href="/account">Account and billing</a> · <a href="/launch">Analyse a job</a></p>`;
  const script = `const statusNode=document.getElementById('status');const form=document.getElementById('resume-form');let version=0;
function el(tag,text,attributes){const node=document.createElement(tag);if(text)node.textContent=text;for(const name in (attributes||{}))node.setAttribute(name,attributes[name]);return node;}
function field(parent,label,value,extra){const id='f'+Math.random().toString(36).slice(2);parent.append(el('label',label,{for:id}));const input=el(extra&&extra.area?'textarea':'input',null,Object.assign({id},extra&&extra.attrs||{}));input.value=value||'';parent.append(input);return input;}
function workBlock(job){const box=el('fieldset',null,{class:'entry'});box.append(el('legend','Job'));const inputs={name:field(box,'Company',job.name,{attrs:{maxlength:'200'}}),position:field(box,'Title',job.position,{attrs:{maxlength:'200'}}),startDate:field(box,'Start (YYYY-MM)',job.startDate,{attrs:{maxlength:'10',placeholder:'2022-03'}}),endDate:field(box,'End (blank if current)',job.endDate,{attrs:{maxlength:'10'}}),highlights:field(box,'Highlights (one per line)',(job.highlights||[]).join('\\n'),{area:true,attrs:{rows:'4',maxlength:'20000'}})};const remove=el('button','Remove',{type:'button'});remove.addEventListener('click',()=>box.remove());box.append(remove);box.read=()=>({name:inputs.name.value,position:inputs.position.value,startDate:inputs.startDate.value,endDate:inputs.endDate.value,highlights:inputs.highlights.value.split(/\\r?\\n/).map((line)=>line.trim()).filter(Boolean)});return box;}
function educationBlock(school){const box=el('fieldset',null,{class:'entry'});box.append(el('legend','Education'));const inputs={institution:field(box,'Institution',school.institution,{attrs:{maxlength:'200'}}),studyType:field(box,'Degree',school.studyType,{attrs:{maxlength:'200'}}),area:field(box,'Field of study',school.area,{attrs:{maxlength:'200'}}),endDate:field(box,'Finished (YYYY)',school.endDate,{attrs:{maxlength:'10'}})};const remove=el('button','Remove',{type:'button'});remove.addEventListener('click',()=>box.remove());box.append(remove);box.read=()=>({institution:inputs.institution.value,studyType:inputs.studyType.value,area:inputs.area.value,endDate:inputs.endDate.value});return box;}
function profileUrl(resume,network){return ((resume.basics&&resume.basics.profiles)||[]).find((item)=>(item.network||'').toLowerCase()===network)?.url||'';}
function show(resume){const basics=resume.basics||{};const location=basics.location||{};const set=(id,value)=>{document.getElementById(id).value=value||'';};set('b-name',basics.name);set('b-label',basics.label);set('b-email',basics.email);set('b-phone',basics.phone);set('b-city',location.city);set('b-country',location.countryCode);set('b-linkedin',profileUrl(resume,'linkedin'));set('b-github',profileUrl(resume,'github'));set('b-url',basics.url);set('b-summary',basics.summary);
const work=document.getElementById('work');work.replaceChildren(...(resume.work||[]).map(workBlock));const education=document.getElementById('education');education.replaceChildren(...(resume.education||[]).map(educationBlock));document.getElementById('skills').value=(resume.skills||[]).map((skill)=>skill.name+((skill.keywords||[]).length?': '+skill.keywords.join(', '):'')).join('\\n');}
function read(){const value=(id)=>document.getElementById(id).value.trim();const profiles=[['LinkedIn',value('b-linkedin')],['GitHub',value('b-github')]].filter((item)=>item[1]).map((item)=>({network:item[0],url:item[1]}));
return {basics:{name:value('b-name'),label:value('b-label'),email:value('b-email'),phone:value('b-phone'),url:value('b-url'),summary:value('b-summary'),location:{city:value('b-city'),countryCode:value('b-country')},profiles},
work:[...document.querySelectorAll('#work fieldset')].map((box)=>box.read()),education:[...document.querySelectorAll('#education fieldset')].map((box)=>box.read()),
skills:value('skills').split(/\\r?\\n/).map((line)=>line.trim()).filter(Boolean).map((line)=>{const parts=line.split(':');return {name:parts[0].trim(),keywords:parts.slice(1).join(':').split(',').map((word)=>word.trim()).filter(Boolean)};})};}
async function load(){try{const response=await fetch('/api/v1/resume');if(response.status===401){location.replace('/login');return;}const result=await response.json();const stored=result.data;version=stored?stored.version:0;show(stored?stored.resume:{});form.hidden=false;statusNode.textContent=stored?'Version '+stored.version+' · saved '+new Date(stored.updatedAt).toLocaleString():'No resume yet. Fill in the form and save.';}catch{statusNode.textContent='Could not load your resume.';}}
document.getElementById('add-work').addEventListener('click',()=>document.getElementById('work').append(workBlock({})));
document.getElementById('add-education').addEventListener('click',()=>document.getElementById('education').append(educationBlock({})));
document.getElementById('import').addEventListener('click',()=>{try{show(JSON.parse(document.getElementById('import-json').value));statusNode.textContent='Imported into the form. Review it, then save.';}catch{statusNode.textContent='That is not valid JSON.';}});
form.addEventListener('submit',async(event)=>{event.preventDefault();const button=document.getElementById('save');button.disabled=true;statusNode.textContent='Saving…';try{const response=await fetch('/api/v1/resume',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(version?{resume:read(),expectedVersion:version}:{resume:read()})});const result=await response.json();if(response.status===409){statusNode.textContent='This resume was changed on another device. Reload the page to get the latest version before saving.';return;}if(!response.ok)throw new Error(result.error?.message||'Could not save.');version=result.data.version;statusNode.textContent='Saved · version '+version;}catch(error){statusNode.textContent=error instanceof Error?error.message:'Could not save.';}finally{button.disabled=false;}});
const cvStatus=document.getElementById('cv-status');
function cvRow(cv){const item=el('li');const name=el('strong',cv.originalName);item.append(name,' · '+Math.max(1,Math.round(cv.sizeBytes/1024))+' KB · ');
const link=(text,format)=>{const anchor=el('a',text,{href:'/api/v1/profile/cv/'+encodeURIComponent(cv.id)+'/download?format='+format,download:''});return anchor;};
if(cv.pdfAvailable)item.append(link('Download PDF','pdf'));else item.append(el('span','No PDF copy',{class:'muted'}));
if(cv.mimeType!=='application/pdf')item.append(' · ',link('Download original','original'));
const remove=el('button','Delete',{type:'button',class:'secondary','aria-label':'Delete '+cv.originalName});item.append(' ',remove);
const fill=el('button','Fill my resume from this CV',{type:'button',class:'secondary'});item.append(' ',fill);fill.addEventListener('click',()=>previewImport(cv.id,fill));
remove.addEventListener('click',async()=>{if(!confirm('Delete '+cv.originalName+'? Profiles that use it will stop attaching it.'))return;remove.disabled=true;
try{const response=await fetch('/api/v1/profile/cv/'+encodeURIComponent(cv.id),{method:'DELETE'});if(!response.ok)throw new Error((await response.json()).error.message);cvStatus.textContent='Deleted '+cv.originalName+'.';loadCvs();}catch(error){cvStatus.textContent=error.message;remove.disabled=false;}});return item;}
async function loadCvs(){try{const response=await fetch('/api/v1/profile/cv');if(!response.ok)return;const files=(await response.json()).data;const list=document.getElementById('cv-list');
list.replaceChildren(...files.map(cvRow));if(!files.length)list.append(el('li','No CV uploaded yet.',{class:'muted'}));}catch{}}
document.getElementById('cv-upload').addEventListener('click',async()=>{const input=document.getElementById('cv-file');const file=input.files&&input.files[0];if(!file){cvStatus.textContent='Choose a file first.';return;}
if(file.size>5*1024*1024){cvStatus.textContent='That file is over 5 MB.';return;}const button=document.getElementById('cv-upload');button.disabled=true;
cvStatus.textContent=/[.]docx?$/i.test(file.name)?'Uploading, scanning and turning it into a PDF…':'Uploading and scanning…';
try{const response=await fetch('/api/v1/profile/cv',{method:'POST',headers:{'content-type':file.type||'application/octet-stream','x-file-name':encodeURIComponent(file.name)},body:file});
const result=await response.json();if(!response.ok)throw new Error(result.error.message);input.value='';
cvStatus.textContent=result.data.pdfAvailable?'Uploaded '+result.data.originalName+'. Applications will use '+result.data.pdfName+'.':'Uploaded '+result.data.originalName+'.';loadCvs();}
catch(error){cvStatus.textContent=error.message||'Upload failed.';}finally{button.disabled=false;}});
let importState=null;
const MODES={basics:[['fill','Fill only details I have not entered'],['replace','Use the CV where it has a value'],['keep','Keep mine']],list:[['add','Add entries I do not have yet'],['replace','Replace mine with the CV list'],['keep','Keep mine']]};
async function previewImport(cvId,button,useAi){button.disabled=true;cvStatus.textContent=useAi?'Reading your CV with AI…':'Reading your CV…';
try{const response=await fetch('/api/v1/resume/import/preview',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({cvId:cvId,useAi:Boolean(useAi)})});const result=await response.json();if(!response.ok)throw new Error(result.error.message);
const reader=result.data.reader;importState={cvId:cvId,version:result.data.version,useAi:reader.kind==='AI'};showImport(result.data);
document.getElementById('cv-import-how').textContent=reader.kind==='AI'?'Your AI model read this CV; anything not found in the CV was left out. Check each section. Nothing is saved until you press Apply.':(reader.problem?reader.problem+' ':'')+'JobPilot read your CV with simple rules (no AI, nothing leaves this server). Check each section: CVs with columns, tables or icons are read less reliably. Nothing is saved until you press Apply.';
document.getElementById('cv-import-ai').hidden=!(reader.aiAvailable&&reader.kind!=='AI');cvStatus.textContent='';}catch(error){cvStatus.textContent=error.message||'Could not read this CV.';}finally{button.disabled=false;}}
function showImport(preview){const panel=document.getElementById('cv-import');document.getElementById('cv-import-name').textContent=preview.source.name;
const warning=document.getElementById('cv-import-warning');const report=preview.report;
warning.hidden=!(report.headingsFound===0||report.unplaced>5);warning.textContent=report.headingsFound===0?'No section headings were found, so only your name and contact details could be read.':report.unplaced+' lines could not be placed. Check the sections below and add anything missing in the editor.';
const left=document.getElementById('cv-import-left');const leftList=document.getElementById('cv-import-left-list');leftList.replaceChildren();for(const line of report.notImported||[])leftList.append(el('li',line));left.hidden=!leftList.children.length;
const holder=document.getElementById('cv-import-sections');holder.replaceChildren();
for(const section of preview.sections){if(!section.found)continue;const box=el('fieldset');box.append(el('legend',section.label));
const counts=section.key==='skills'?section.found+' groups found, '+section.added+' new skills':section.key==='basics'?section.found+' details found, '+section.added+' you have not entered':section.found+' found, '+section.current+' in your resume, '+section.added+' new';
box.append(el('p',counts,{class:'muted'}));const list=el('ul');for(const line of section.preview)list.append(el('li',line));box.append(list);
for(const difference of section.differences||[])box.append(el('p','CV says '+difference.cv+' for '+difference.field+'; you have '+difference.current+'.',{class:'muted'}));
const id='cv-import-'+section.key;box.append(el('label','What to do',{for:id}));const select=el('select',null,{id:id,'data-section':section.key});
for(const [value,text] of (section.key==='basics'?MODES.basics:MODES.list))select.append(el('option',text,{value:value}));select.value=preview.choices[section.key];box.append(select);holder.append(box);}
panel.hidden=false;const heading=document.getElementById('cv-import-heading');heading.setAttribute('tabindex','-1');heading.focus();panel.scrollIntoView({behavior:'smooth',block:'start'});}
document.getElementById('cv-import-cancel').addEventListener('click',()=>{document.getElementById('cv-import').hidden=true;importState=null;});
document.getElementById('cv-import-apply').addEventListener('click',async()=>{if(!importState)return;const button=document.getElementById('cv-import-apply');button.disabled=true;
const choices={};for(const select of document.querySelectorAll('#cv-import-sections select'))choices[select.getAttribute('data-section')]=select.value;
try{const response=await fetch('/api/v1/resume/import/apply',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({cvId:importState.cvId,version:importState.version,choices:choices,useAi:importState.useAi})});const result=await response.json();
if(response.status===409&&result.error.code==='CONFLICT'){cvStatus.textContent=result.error.message;return;}if(!response.ok)throw new Error(result.error.message);
document.getElementById('cv-import').hidden=true;importState=null;cvStatus.textContent='Your resume was updated from your CV (version '+result.data.version+'). Check it below.';load();}
catch(error){cvStatus.textContent=error.message||'Could not update your resume.';}finally{button.disabled=false;}});
document.getElementById('cv-import-ai-button').addEventListener('click',(event)=>{if(importState)previewImport(importState.cvId,event.currentTarget,true);});
load();loadCvs();`;
  return page(body, script);
}

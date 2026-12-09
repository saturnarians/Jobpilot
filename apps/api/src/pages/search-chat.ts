/**
 * Search chat page (docs/features/search-chat.md): describe the job you want, check the settings JobPilot
 * understood, and save them as a search. Memory is shown in full and changes only when the user says yes.
 * The script below lives in a template literal: it deliberately contains no backslashes and no template syntax.
 */
import { page } from './layout.ts';

export function renderSearchChatPage(): { html: string; nonce: string } {
  const body = `<div class="eyebrow">JobPilot · Jobs</div><h1>Describe the job you want</h1>
<p>Say it in your own words: the role, where, remote or not, a minimum pay, anything to avoid. JobPilot turns it into search settings you can check and save.</p>
<div class="chat-layout">
<section aria-labelledby="chat-heading">
<h2 id="chat-heading" class="visually-hidden">Chat</h2>
<div id="messages" class="chat" role="log" aria-live="polite"></div>
<div id="suggest" class="suggest" hidden></div>
<form id="composer" class="composer">
<label for="message">Message</label>
<textarea id="message" rows="3" maxlength="2000" placeholder="e.g. Senior backend roles, remote or in Lagos, at least USD 80k a year, no crypto"></textarea>
<button id="send" type="submit">Send</button> <span id="chat-status" class="muted" role="status"></span>
</form>
<p class="muted" id="privacy">Your messages are sent to the AI model this server uses to understand them. Chats are deleted automatically 30 days after the last message, and you can delete one any time.</p>
</section>
<section aria-labelledby="proposal-heading" class="proposal">
<h2 id="proposal-heading">Your search</h2>
<p id="summary" class="summary"></p>
<details id="edit"><summary>Adjust by hand</summary>
<label for="p-query">Role, skill or company</label><input id="p-query" maxlength="100">
<label for="p-location">Location</label><input id="p-location" maxlength="100">
<label for="p-mode">Work mode</label><select id="p-mode"><option value="">Any</option><option value="REMOTE">Remote</option><option value="HYBRID">Hybrid</option><option value="ONSITE">On-site</option></select>
<label for="p-pay">Minimum pay per year</label><input id="p-pay" type="number" min="0" step="1000" inputmode="numeric">
<label for="p-currency">Currency</label><input id="p-currency" maxlength="3" placeholder="USD" autocapitalize="characters">
<label class="check"><input id="p-unstated" type="checkbox" checked> Include jobs that don't publish pay</label>
<label for="p-exclude">Avoid these words (comma separated)</label><input id="p-exclude" maxlength="600">
<label for="p-min">Recommend jobs scoring at least</label><select id="p-min"></select>
<button id="p-apply" type="button" class="secondary">Update</button>
</details>
<p><a id="preview" href="/jobs">Preview matching jobs</a></p>
<label for="save-name">Name</label><input id="save-name" maxlength="100">
<p><button id="save" type="button">Save as a search</button> <span id="save-status" class="muted" role="status"></span></p>
<p class="muted">Nothing is saved as a search until you press Save. Saved searches are scored every few hours; nothing is ever submitted for you.</p>
</section>
</div>
<section aria-labelledby="memory-heading">
<h2 id="memory-heading">What JobPilot knows about your search</h2>
<p class="muted">New chats start from this list. Lines are added only when you say yes, and never include personal details such as visa status, health, family, age or what you earn now.</p>
<ul id="memory" class="memory"></ul>
<form id="memory-add" class="inline-form"><label for="m-kind">Add</label><select id="m-kind"></select><input id="m-value" maxlength="120" aria-label="Value"><button type="submit" class="secondary">Add</button></form>
<p><button id="forget-all" type="button" class="secondary">Forget everything</button> <span id="memory-status" class="muted" role="status"></span></p>
</section>
<section aria-labelledby="past-heading">
<h2 id="past-heading">Past chats</h2>
<p><button id="new-chat" type="button" class="secondary">New chat</button></p>
<ul id="chats" class="searches"></ul>
</section>
<p class="muted"><a href="/jobs">Back to jobs</a> · <a href="/jobs?view=recommended">Recommended for you</a></p>`;
  const script = `function el(tag,text,attributes){const node=document.createElement(tag);if(text)node.textContent=text;for(const name in (attributes||{}))node.setAttribute(name,attributes[name]);return node;}
async function api(path,options){const opts=Object.assign({},options||{});if(opts.body)opts.headers=Object.assign({'content-type':'application/json'},opts.headers||{});
const response=await fetch(path,opts);const result=await response.json().catch(()=>({}));
if(response.status===401){const error=new Error('signin');error.signin=true;throw error;}if(!response.ok)throw new Error(result.error&&result.error.message||'Something went wrong.');return result.data;}
const KINDS={ROLE:'Role',SKILL:'Skill',LOCATION:'Location',WORK_MODE:'Work mode',MIN_PAY:'Minimum pay',SENIORITY:'Seniority',INDUSTRY:'Industry',AVOID:'Avoid'};
const MODE={'':'',REMOTE:'remote',HYBRID:'hybrid',ONSITE:'on-site'};
let chatId=null;let proposal=null;
const messages=document.getElementById('messages');const chatStatus=document.getElementById('chat-status');
function signIn(target){target.replaceChildren(el('a','Sign in to use the search chat',{href:'/login?returnTo=%2Fjobs%2Fchat'}));}
function describe(p){const pay=p.minPay&&p.payCurrency?p.payCurrency+' '+Math.round(p.minPay/1000)+'K+ a year'+(p.includeUnstatedPay?'':' (hide jobs without pay)'):'';
return [p.query||'any role',p.location,MODE[p.workMode],pay,'fit '+p.minScore+'+',p.exclude.length?'not '+p.exclude.join(', '):''].filter(Boolean).join(' · ');}
function addMessage(role,content){const item=el('div','',{class:'msg '+(role==='USER'?'mine':'theirs')});item.append(el('span',role==='USER'?'You':'JobPilot',{class:'who'}),el('p',content));messages.append(item);item.scrollIntoView({block:'nearest'});}
function showProposal(p){proposal=p;document.getElementById('summary').textContent=describe(p);
document.getElementById('p-query').value=p.query;document.getElementById('p-location').value=p.location;document.getElementById('p-mode').value=p.workMode;
document.getElementById('p-pay').value=p.minPay==null?'':String(p.minPay);document.getElementById('p-currency').value=p.payCurrency||'';
document.getElementById('p-unstated').checked=p.includeUnstatedPay;document.getElementById('p-exclude').value=p.exclude.join(', ');document.getElementById('p-min').value=String(p.minScore);
const params=new URLSearchParams();if(p.query)params.set('query',p.query);if(p.location)params.set('location',p.location);if(p.workMode)params.set('workMode',p.workMode);
document.getElementById('preview').href='/jobs'+(params.toString()?'?'+params:'');
const name=document.getElementById('save-name');if(!name.dataset.touched)name.value=[p.query,p.location,MODE[p.workMode]].filter(Boolean).join(', ').slice(0,100);}
document.getElementById('save-name').addEventListener('input',(event)=>{event.target.dataset.touched='1';});
// Memory suggestions: each one waits for Yes or No; nothing is remembered otherwise.
function showSuggestions(items){const box=document.getElementById('suggest');box.replaceChildren();box.hidden=!items.length;
if(!items.length)return;box.append(el('p','Remember for future chats?',{class:'muted'}));
for(const item of items){const row=el('p','',{class:'suggestion'});row.append(el('span',KINDS[item.kind]+': '+item.value+' '));
const yes=el('button','Yes',{type:'button'});const no=el('button','No',{type:'button',class:'secondary'});
yes.addEventListener('click',async()=>{yes.disabled=no.disabled=true;try{await api('/api/v1/search-memory',{method:'POST',body:JSON.stringify(item)});row.replaceChildren(el('span','Remembered: '+KINDS[item.kind]+': '+item.value,{class:'muted'}));loadMemory();}
catch(error){row.append(el('span',' '+error.message,{class:'muted'}));}});
no.addEventListener('click',()=>{row.remove();if(!box.querySelector('.suggestion'))box.hidden=true;});
row.append(yes,document.createTextNode(' '),no);box.append(row);}}
async function openChat(id){chatId=id;messages.replaceChildren();showSuggestions([]);
try{const data=await api('/api/v1/search-chats/'+encodeURIComponent(id));for(const turn of data.messages)addMessage(turn.role,turn.content);showProposal(data.proposal);
document.getElementById('privacy').textContent='Your messages are sent to the AI model this server uses to understand them. This chat will be deleted on '+new Date(data.expiresAt).toLocaleDateString()+' unless you keep chatting; you can delete it any time.';}
catch(error){if(error.signin)signIn(chatStatus);else chatStatus.textContent=error.message;}}
async function newChat(){try{const data=await api('/api/v1/search-chats',{method:'POST',body:'{}'});await openChat(data.id);loadChats();document.getElementById('message').focus();}
catch(error){if(error.signin)signIn(chatStatus);else chatStatus.textContent=error.message;}}
document.getElementById('composer').addEventListener('submit',async(event)=>{event.preventDefault();const box=document.getElementById('message');const text=box.value.trim();if(!text||!chatId)return;
const button=document.getElementById('send');button.disabled=true;chatStatus.textContent='Thinking…';addMessage('USER',text);box.value='';
try{const data=await api('/api/v1/search-chats/'+encodeURIComponent(chatId)+'/messages',{method:'POST',body:JSON.stringify({message:text})});
addMessage('ASSISTANT',data.reply);showProposal(data.proposal);showSuggestions(data.remember);chatStatus.textContent='';loadChats();}
catch(error){chatStatus.textContent=error.signin?'Sign in again to keep chatting.':error.message;box.value=text;}finally{button.disabled=false;box.focus();}});
document.getElementById('message').addEventListener('keydown',(event)=>{if(event.key==='Enter'&&!event.shiftKey){event.preventDefault();document.getElementById('composer').requestSubmit();}});
for(let score=10;score>=1;score--)document.getElementById('p-min').append(el('option',score+(score===10?'':' or more'),{value:String(score)}));
document.getElementById('p-apply').addEventListener('click',async()=>{if(!chatId)return;const pay=document.getElementById('p-pay').value.trim();
const body={query:document.getElementById('p-query').value,location:document.getElementById('p-location').value,workMode:document.getElementById('p-mode').value,
minPay:pay?Number(pay):null,payCurrency:document.getElementById('p-currency').value,includeUnstatedPay:document.getElementById('p-unstated').checked,
exclude:document.getElementById('p-exclude').value.split(',').map((word)=>word.trim()).filter(Boolean),minScore:Number(document.getElementById('p-min').value)};
try{showProposal(await api('/api/v1/search-chats/'+encodeURIComponent(chatId)+'/proposal',{method:'PUT',body:JSON.stringify(body)}));}catch(error){chatStatus.textContent=error.message;}});
document.getElementById('save').addEventListener('click',async()=>{if(!chatId)return;const button=document.getElementById('save');const note=document.getElementById('save-status');button.disabled=true;note.textContent='';
try{await api('/api/v1/search-chats/'+encodeURIComponent(chatId)+'/save',{method:'POST',body:JSON.stringify({name:document.getElementById('save-name').value})});
note.replaceChildren('Saved. ',el('a','See recommendations',{href:'/jobs?view=recommended'}));}catch(error){note.textContent=error.signin?'Sign in to save searches.':error.message;}finally{button.disabled=false;}});
// Memory list
for(const kind in KINDS)document.getElementById('m-kind').append(el('option',KINDS[kind],{value:kind}));
async function loadMemory(){const list=document.getElementById('memory');list.replaceChildren();
try{const data=await api('/api/v1/search-memory');if(!data.length){list.append(el('li','Nothing yet.',{class:'muted'}));return;}
for(const item of data){const row=el('li');row.append(el('span',KINDS[item.kind]+': ',{class:'muted'}),el('span',item.value+' '));
const remove=el('button','Forget',{type:'button',class:'secondary','aria-label':'Forget '+KINDS[item.kind]+' '+item.value});
remove.addEventListener('click',async()=>{remove.disabled=true;try{await api('/api/v1/search-memory/'+encodeURIComponent(item.id),{method:'DELETE'});loadMemory();}catch(error){remove.disabled=false;document.getElementById('memory-status').textContent=error.message;}});
row.append(remove);list.append(row);}}catch(error){if(!error.signin)list.append(el('li',error.message,{class:'muted'}));}}
document.getElementById('memory-add').addEventListener('submit',async(event)=>{event.preventDefault();const value=document.getElementById('m-value');const note=document.getElementById('memory-status');note.textContent='';
try{await api('/api/v1/search-memory',{method:'POST',body:JSON.stringify({kind:document.getElementById('m-kind').value,value:value.value})});value.value='';loadMemory();}catch(error){note.textContent=error.message;}});
document.getElementById('forget-all').addEventListener('click',async(event)=>{const button=event.target;if(button.dataset.confirm!=='1'){button.dataset.confirm='1';button.textContent='Confirm: forget everything';return;}
button.disabled=true;try{await api('/api/v1/search-memory',{method:'DELETE'});button.dataset.confirm='';button.textContent='Forget everything';loadMemory();}catch(error){document.getElementById('memory-status').textContent=error.message;}finally{button.disabled=false;}});
// Past chats
async function loadChats(){const list=document.getElementById('chats');list.replaceChildren();
try{const data=await api('/api/v1/search-chats');if(!data.length){list.append(el('li','None yet.',{class:'muted'}));return data;}
for(const chat of data){const row=el('li');const open=el('button',chat.title,{type:'button',class:'link'+(chat.id===chatId?' current':'')});open.addEventListener('click',()=>openChat(chat.id).then(loadChats));
const meta=el('span',' · '+new Date(chat.updatedAt).toLocaleDateString()+' · deleted '+new Date(chat.expiresAt).toLocaleDateString(),{class:'muted'});
const remove=el('button','Delete',{type:'button',class:'secondary'});
remove.addEventListener('click',async()=>{if(remove.dataset.confirm!=='1'){remove.dataset.confirm='1';remove.textContent='Confirm delete';return;}remove.disabled=true;
try{await api('/api/v1/search-chats/'+encodeURIComponent(chat.id),{method:'DELETE'});if(chat.id===chatId){chatId=null;await newChat();}else loadChats();}catch(error){remove.disabled=false;chatStatus.textContent=error.message;}});
row.append(open,meta,document.createTextNode(' '),remove);list.append(row);}return data;}catch(error){if(error.signin)signIn(list);return [];}}
document.getElementById('new-chat').addEventListener('click',newChat);
(async()=>{loadMemory();const chats=await loadChats();if(chats&&chats.length){await openChat(chats[0].id);loadChats();}else if(chats)await newChat();})();`;
  return page(body, script);
}

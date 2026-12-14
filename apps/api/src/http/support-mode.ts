/**
 * Support access in the API and the browser (docs/operations/support-access.md). The browser tab that opened the access
 * sends its id with every request; only requests carrying a live id act as the user. Other tabs stay the admin's own,
 * and once the access ends its requests are refused, so nothing meant for the user is written to the admin's account.
 */
export const SUPPORT_HEADER = 'x-jobpilot-support';

/** Not available in someone else's account: giving consent, paying, leaving with all their data, or closing the account. */
const REFUSED: ReadonlyArray<[methods: RegExp, path: RegExp]> = [
  [/./, /^\/api\/v1\/account\/(export|delete)$/],
  [/^(?!GET)/, /^\/api\/v1\/billing(\/|$)/],
  [/^(?!GET)/, /^\/api\/v1\/(execution-preference|generation-preference)$/],
  [/^POST$/, /^\/api\/v1\/execution-consents$/],
  [/^POST$/, /^\/api\/v1\/instant-apply\/sessions\/[^/]+\/generation-consent$/],
  [/^PUT$/, /^\/api\/v1\/saved-searches\/[^/]+\/automation$/],
  // These can show sensitive answers as they were typed into a form.
  [/./, /^\/api\/v1\/instant-apply\/sessions\/[^/]+\/(quick-fill|prefill-rehearsals\/[^/]+\/screenshot)$/i],
  // Approving submits an application; tokens and Telegram links would outlive the visit.
  [/./, /^\/api\/v1\/remote-apply\/requests\/[^/]+\/(approve|screenshot)$/i],
  [/./, /^\/api\/v1\/(api-tokens|telegram)(\/|$)/],
  // A user's own AI key is their billing relationship with a provider: theirs to add, change or remove.
  [/./, /^\/api\/v1\/own-ai$/],
  [/./, /^\/api\/v1\/(admin|extension)\//],
];
export const refusedInSupport = (method: string, path: string): boolean => REFUSED.some(([methods, pattern]) => methods.test(method) && pattern.test(path));

/** First script on every page. It must stay free of backslashes: it is a template literal. */
export const supportScript = `(()=>{let access=null;try{access=JSON.parse(sessionStorage.getItem('jobpilot_support'));}catch{}
if(!access||!access.id)return;
const send=window.fetch.bind(window);const own=(url)=>!url.startsWith('/api/')||url.startsWith('/api/v1/admin/')||url.startsWith('/api/v1/auth/');
const forget=(next)=>{sessionStorage.removeItem('jobpilot_support');location.assign(next);};
window.fetch=async(path,options)=>{if(own(String(path)))return send(path,options);
const headers=new Headers(options&&options.headers);headers.set('${SUPPORT_HEADER}',access.id);const response=await send(path,Object.assign({},options,{headers}));
if(response.status===403){const body=await response.clone().json().catch(()=>({}));if(body.error&&body.error.code==='SUPPORT_ENDED'){alert('Your access to '+access.email+' has ended. The last action was not saved.');forget('/dashboard');}}
return response;};
const bar=document.createElement('div');bar.className='notice support-bar';bar.setAttribute('role','region');bar.setAttribute('aria-label','Support access');
const text=document.createElement('strong');text.textContent='You are working in the account of '+access.email+' until '+new Date(access.expiresAt).toLocaleTimeString()+'. Changes are saved to their account and recorded. ';
const leave=document.createElement('button');leave.type='button';leave.className='secondary';leave.textContent='Leave this account';
leave.addEventListener('click',async()=>{leave.disabled=true;await send('/api/v1/admin/support-access/'+access.id,{method:'DELETE'}).catch(()=>{});forget('/admin');});
bar.append(text,leave);document.body.prepend(bar);
document.addEventListener('click',async(event)=>{const link=event.target.closest&&event.target.closest('a[href^="/api/"]');if(!link||own(link.getAttribute('href')))return;event.preventDefault();
const response=await window.fetch(link.getAttribute('href'));if(!response.ok){const body=await response.json().catch(()=>({}));alert(body.error&&body.error.message||'Could not download that.');return;}
const name=(response.headers.get('content-disposition')||'').split('filename="')[1];const file=document.createElement('a');file.href=URL.createObjectURL(await response.blob());file.download=name?name.split('"')[0]:'download';file.click();});})();`;

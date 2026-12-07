/** Chrome extension authorization page (authorization code + PKCE consent). */
import { page } from './layout.ts';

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
  const canFill = input.scopes.includes('instant_apply:fill:read');
  const canQuickFill = input.scopes.includes('instant_apply:quick_fill');
  const body = `<div class="eyebrow">JobPilot · Browser extension</div><h1>Connect your browser.</h1>
<p>The JobPilot extension is requesting permission to create Instant Apply intake sessions and read their processing status.</p>
<ul><li>Capture a job page only after you click the extension.</li><li>Send the page details only when you click Apply with JobPilot on that page.</li><li>Create and view Instant Apply sessions in your own JobPilot account.</li>${canFill ? '<li>Fill the application form on the page you are viewing, only after you click Fill, using your confirmed profile facts and approved drafts for that job.</li>' : ''}${canQuickFill ? '<li>One-click apply: send the job, pick your profile if you have only one, and, only if you switch it on in the extension and in your settings, draft answers to open questions on the form for you to read. Sensitive questions (salary, visa, equal opportunity) are never drafted.</li>' : ''}</ul>
<p class="muted">${canFill ? `It never submits applications for you. It cannot access unconfirmed facts, ${canQuickFill ? 'drafts other than the ones it writes into the form' : 'unapproved drafts'}, your applications or employer accounts.` : 'It cannot access your CV, profile facts, applications, employer accounts or submit applications.'}</p>
<button id="authorize" type="button">Authorize JobPilot extension</button><div id="status" role="status" aria-live="polite"></div>
<p class="muted"><a href="/launch">Cancel and return to JobPilot</a></p>`;
  const script = `const auth=${safeInput};const button=document.getElementById('authorize');const status=document.getElementById('status');button.addEventListener('click',async()=>{button.disabled=true;status.textContent='Creating a one-time authorization code…';try{const response=await fetch('/api/v1/extension/authorization-codes',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(auth)});const result=await response.json();if(!response.ok)throw new Error(result.error?.message||'Could not authorize the extension.');const callback=new URL(auth.redirectUri);callback.searchParams.set('code',result.data.code);callback.searchParams.set('state',auth.state);location.assign(callback.toString());}catch(error){status.textContent=error instanceof Error?error.message:'Authorization failed.';button.disabled=false;}});`;
  return page(body, script);
}

/** Job launcher page (analyse a job, or start Instant Apply). */
import { escapeHtml, page } from './layout.ts';

export function renderLauncherPage(initialUrl = '', mode: 'analysis' | 'instant' = 'analysis'): { html: string; nonce: string } {
  const heading = mode === 'instant' ? 'Prepare from a job link.' : 'Start with job analysis.';
  const body = `<div class="eyebrow">JobPilot · ${mode === 'instant' ? 'Instant preparation' : 'Analysis first'}</div><h1>${heading}</h1>
<p>Paste a public job-page URL. JobPilot will validate the destination and extract the listing. Choose a candidate profile before matching; document generation stays disabled until you explicitly opt in.</p>
<form id="intake"><label for="job-url">Job page URL</label><input id="job-url" name="url" type="url" inputmode="url" maxlength="2048" placeholder="https://company.com/careers/job" value="${escapeHtml(initialUrl)}" required>
<label class="check"><input id="consent" type="checkbox" required>I agree that JobPilot may retrieve and extract this public job page for my review.</label><button id="submit" type="submit">Preview this job</button></form><div id="status" role="status" aria-live="polite"></div>
<p class="muted">Only public HTTPS pages are supported. We do not access cookies, passwords, private pages or internal network addresses.</p>`;
  // The body is read so the request finishes instead of staying open.
  // Checked here, not on the server: the SameSite=Strict cookie is missing when a signed-in person follows a link from another site.
  const script = `fetch('/api/v1/auth/me').then((response)=>{if(response.status===401)location.replace('/login?returnTo='+encodeURIComponent(location.pathname+location.search));return response.text();}).catch(()=>{});const form=document.getElementById('intake');const input=document.getElementById('job-url');const button=document.getElementById('submit');const status=document.getElementById('status');let idempotencyKey=null;input.addEventListener('input',()=>{idempotencyKey=null;});form.addEventListener('submit',async(event)=>{event.preventDefault();button.disabled=true;status.textContent='Validating the job page and creating your session…';idempotencyKey=idempotencyKey||crypto.randomUUID();try{const response=await fetch('/api/v1/instant-apply/intakes',{method:'POST',headers:{'content-type':'application/json','idempotency-key':idempotencyKey},body:JSON.stringify({sourceUrl:input.value.trim(),consent:{processJobPage:document.getElementById('consent').checked,policyVersion:'1'}})});const result=await response.json();if(!response.ok)throw new Error(result.error?.message||'Could not start this job preview.');location.assign('/instant-apply/sessions/'+encodeURIComponent(result.data.sessionId)+'?mode='+${JSON.stringify(mode)});}catch(error){status.textContent=error instanceof Error?error.message:'Something went wrong.';button.disabled=false;}});`;
  return page(body, script);
}

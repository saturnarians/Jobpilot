/** Sign-in page. */
import { page } from './layout.ts';

export function renderLoginPage(returnTo = '/launch'): { html: string; nonce: string } {
  const safeReturnTo = returnTo === '/launch' || returnTo.startsWith('/extension/authorize?') ? returnTo : '/launch';
  const body = `<div class="eyebrow">JobPilot · Account</div><h1>Welcome back.</h1>
<p>Sign in with your verified JobPilot account to continue.</p>
<form id="login"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<button id="submit" type="submit">Sign in</button></form><div id="status" role="status" aria-live="polite"></div>
<p class="muted">New accounts must be registered and email-verified before sign-in. <a href="/launch">Back to URL launcher</a></p>`;
  const script = `const returnTo=${JSON.stringify(safeReturnTo).replace(/</g, '\\u003c')};const form=document.getElementById('login');const button=document.getElementById('submit');const status=document.getElementById('status');form.addEventListener('submit',async(event)=>{event.preventDefault();button.disabled=true;status.textContent='Signing in…';try{const response=await fetch('/api/v1/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:document.getElementById('email').value,password:document.getElementById('password').value})});const result=await response.json();if(!response.ok)throw new Error(result.error?.message||'Sign in failed.');location.assign(returnTo);}catch(error){status.textContent=error instanceof Error?error.message:'Sign in failed.';button.disabled=false;}});`;
  return page(body, script);
}

/** Sign-up and email-verification pages. */
import { authPage, passwordField } from './layout.ts';
import { GOOGLE_LOGO, googleHref } from './login.ts';

export interface SignupPageOptions {
  /** Shows "Continue with Google" when Google sign-in is configured. */
  googleEnabled?: boolean;
}

/**
 * Create-account page. Outside production, the API returns the verification token instead of emailing it,
 * so the page offers a one-click "verify now" link. In production it only says "check your email".
 */
export function renderSignupPage(options: SignupPageOptions = {}): { html: string; nonce: string } {
  const google = `<a class="button" id="google" href="${googleHref(options.googleEnabled, '/dashboard')}">${GOOGLE_LOGO}Continue with Google</a><p class="auth-or">or</p>`;
  const body = `<h1>Create your account</h1>
${google}
<form id="signup"><label for="email" class="visually-hidden">Email address</label><input id="email" name="email" type="email" autocomplete="email" placeholder="Email address" required>
<label for="password" class="visually-hidden">Password</label>${passwordField('id="password" name="password" autocomplete="new-password" minlength="12" maxlength="256" placeholder="Password" required aria-describedby="password-help"')}
<p id="password-help" class="muted auth-help">At least 12 characters. A few random words is easier to remember than symbols.</p>
<label for="confirm" class="visually-hidden">Repeat password</label>${passwordField('id="confirm" name="confirm" autocomplete="new-password" placeholder="Repeat password" required')}
<p class="muted auth-help">By creating an account you agree to the <a href="/terms">terms of use</a> and the <a href="/privacy">privacy policy</a>.</p>
<button id="submit" type="submit">Create account</button></form>
<div id="status" role="status" aria-live="polite"></div>
<section id="sent" hidden><h2>Check your email</h2><p>We sent a verification link to <strong id="sent-to"></strong>. Open it to finish, then sign in.</p>
<p id="dev" hidden class="muted">Development server (no email service configured): <a id="dev-link" href="#">verify this account now</a>.</p>
<p class="muted">No email after a few minutes? <a href="/verify-email">Send it again</a>.</p></section>
<p class="muted">Already have an account? <a href="/login?returnTo=%2Fdashboard">Sign in</a></p>`;
  const script = `const postRetrying=async(url,init,status)=>{for(let attempt=0;;attempt++){const response=await fetch(url,init);if(response.status!==503||attempt>=12)return response;status.textContent='Lots of people are signing in. Trying again in a moment…';const wait=(Number(response.headers.get('retry-after'))||3)*1000;await new Promise((done)=>setTimeout(done,wait*(1+Math.random())));}};const form=document.getElementById('signup');const button=document.getElementById('submit');const status=document.getElementById('status');
form.addEventListener('submit',async(event)=>{event.preventDefault();const email=document.getElementById('email').value.trim();const password=document.getElementById('password').value;
if(password!==document.getElementById('confirm').value){status.textContent='The two passwords do not match.';return;}
button.disabled=true;status.textContent='Creating your account…';
try{const response=await postRetrying('/api/v1/auth/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email,password})},status);const result=await response.json().catch(()=>({}));
if(!response.ok)throw new Error(result.error?.message||'Could not create the account.');
form.hidden=true;status.textContent='';document.getElementById('sent-to').textContent=email;document.getElementById('sent').hidden=false;
const devToken=result.data?.developmentVerificationToken;if(devToken){document.getElementById('dev-link').href='/verify-email#token='+encodeURIComponent(devToken);document.getElementById('dev').hidden=false;}}
catch(error){status.textContent=error instanceof Error?error.message:'Could not create the account.';button.disabled=false;}});`;
  return authPage(body, script, 'Create account');
}

/**
 * Landing page for the emailed link, `/verify-email#token=…`. The token sits in the URL fragment, which the
 * browser never sends to any server, so it stays out of access logs, proxies and Referer headers. The script
 * removes it from the address bar before calling the API. Without a token, the page offers to resend the email.
 */
export function renderVerifyEmailPage(): { html: string; nonce: string } {
  const body = `<h1>Verify your email</h1>
<div id="status" role="status" aria-live="polite"></div>
<section id="done" hidden><p>Your email is verified.</p><p><a class="button" href="/login?returnTo=%2Fdashboard">Sign in</a></p></section>
<form id="resend" hidden><p>Enter your email and we will send a new verification link. Links expire, and each works once.</p>
<label for="email" class="visually-hidden">Email address</label><input id="email" type="email" autocomplete="email" placeholder="Email address" required>
<button id="send" type="submit">Send verification email</button></form>
<p id="dev" hidden class="muted">Development server: <a id="dev-link" href="#">verify now</a>.</p>
<p class="muted"><a href="/signup">Create an account</a> · <a href="/login">Sign in</a></p>`;
  const script = `const status=document.getElementById('status');const resend=document.getElementById('resend');
async function post(path,body){const response=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const result=await response.json().catch(()=>({}));if(!response.ok)throw new Error(result.error?.message||'Request failed.');return result.data||{};}
async function verify(token){status.textContent='Verifying…';try{await post('/api/v1/auth/verify-email',{token});status.textContent='';document.getElementById('done').hidden=false;}
catch(error){status.textContent='This link is invalid, expired or already used. Request a new one below.';resend.hidden=false;}}
resend.addEventListener('submit',async(event)=>{event.preventDefault();const button=document.getElementById('send');button.disabled=true;
try{const data=await post('/api/v1/auth/verification/resend',{email:document.getElementById('email').value.trim()});
status.textContent='If that address has an unverified account, a new link is on its way.';
if(data.developmentVerificationToken){document.getElementById('dev-link').href='/verify-email#token='+encodeURIComponent(data.developmentVerificationToken);document.getElementById('dev').hidden=false;}}
catch(error){status.textContent=error.message;}finally{button.disabled=false;}});
document.getElementById('dev-link').addEventListener('click',(event)=>{event.preventDefault();const token=new URLSearchParams(new URL(event.currentTarget.href).hash.slice(1)).get('token');document.getElementById('dev').hidden=true;resend.hidden=true;if(token)verify(token);});
const token=new URLSearchParams(location.hash.slice(1)).get('token');history.replaceState(null,'',location.pathname);
if(token)verify(token);else resend.hidden=false;`;
  return authPage(body, script, 'Verify email');
}

/**
 * Forgot-password flow on one page. Without a token: ask for the email, always answer the same way. With
 * `#token=` (from the emailed link): choose a new password. Signing in again is required afterwards, because
 * a reset ends every existing session.
 */
export function renderResetPasswordPage(): { html: string; nonce: string } {
  const body = `<h1>Reset your password</h1>
<div id="status" role="status" aria-live="polite"></div>
<form id="request" hidden><p>Enter your account email and we will send a link to choose a new password.</p>
<label for="email" class="visually-hidden">Email address</label><input id="email" type="email" autocomplete="email" placeholder="Email address" required>
<button id="send" type="submit">Send reset link</button></form>
<p id="dev" hidden class="muted">Development server: <a id="dev-link" href="#">open the reset link</a>.</p>
<form id="choose" hidden><label for="password" class="visually-hidden">New password</label>${passwordField('id="password" autocomplete="new-password" minlength="12" maxlength="256" placeholder="New password" required aria-describedby="password-help"')}
<p id="password-help" class="muted auth-help">At least 12 characters. Signing out everywhere else is part of the reset.</p>
<label for="confirm" class="visually-hidden">Repeat new password</label>${passwordField('id="confirm" autocomplete="new-password" placeholder="Repeat new password" required')}
<button id="save" type="submit">Save new password</button></form>
<section id="done" hidden><p>Your password is changed and every other session is signed out.</p><p><a class="button" href="/login?returnTo=%2Fdashboard">Sign in</a></p></section>
<p class="muted"><a href="/login">Sign in</a> · <a href="/signup">Create an account</a></p>`;
  const script = `const status=document.getElementById('status');const requestForm=document.getElementById('request');const choose=document.getElementById('choose');let token=null;
async function post(path,body){const response=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const result=await response.json().catch(()=>({}));if(!response.ok){const error=new Error(result.error?.message||'Request failed.');error.status=response.status;throw error;}return result.data||{};}
function useToken(value){token=value;requestForm.hidden=true;document.getElementById('dev').hidden=true;choose.hidden=false;status.textContent='';}
requestForm.addEventListener('submit',async(event)=>{event.preventDefault();const button=document.getElementById('send');button.disabled=true;
try{const data=await post('/api/v1/auth/password-reset/request',{email:document.getElementById('email').value.trim()});
status.textContent='If that address has an account, a reset link is on its way. It expires soon and works once.';
if(data.developmentResetToken){document.getElementById('dev-link').dataset.token=data.developmentResetToken;document.getElementById('dev').hidden=false;}}
catch(error){status.textContent=error.message;}finally{button.disabled=false;}});
document.getElementById('dev-link').addEventListener('click',(event)=>{event.preventDefault();useToken(event.currentTarget.dataset.token);});
choose.addEventListener('submit',async(event)=>{event.preventDefault();const password=document.getElementById('password').value;
if(password!==document.getElementById('confirm').value){status.textContent='The two passwords do not match.';return;}
const button=document.getElementById('save');button.disabled=true;
try{await post('/api/v1/auth/password-reset/confirm',{token,password});choose.hidden=true;status.textContent='';document.getElementById('done').hidden=false;}
catch(error){status.textContent=error.status===400&&/12/.test(error.message)?error.message:'This link is invalid, expired or already used. Request a new one.';if(!/12/.test(error.message)){choose.hidden=true;requestForm.hidden=false;}}
finally{button.disabled=false;}});
const fromLink=new URLSearchParams(location.hash.slice(1)).get('token');history.replaceState(null,'',location.pathname);
if(fromLink)useToken(fromLink);else requestForm.hidden=false;`;
  return authPage(body, script, 'Reset password');
}

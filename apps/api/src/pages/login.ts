/** Sign-in page. */
import { escapeHtml, page } from './layout.ts';
import { safeReturnTo as safeReturnToPath } from '../http/http.ts';

export interface LoginPageOptions {
  /** Shows "Continue with Google" when Google sign-in is configured. */
  googleEnabled?: boolean;
  /** A short code from a failed Google sign-in, mapped to a fixed message (never echoed raw). */
  error?: string | null;
}

const GOOGLE_ERRORS: Record<string, string> = {
  google: 'Google sign-in did not complete. Try again.',
  email_unverified: 'Google has not verified that email address, so it cannot be used to sign in.',
  suspended: 'This account is suspended. Contact support if you think this is a mistake.',
};

export function renderLoginPage(returnTo = '/launch', options: LoginPageOptions = {}): { html: string; nonce: string } {
  const safeReturnTo = safeReturnToPath(returnTo);
  const errorMessage = options.error ? GOOGLE_ERRORS[options.error] ?? GOOGLE_ERRORS.google : '';
  const google = options.googleEnabled
    ? `<p><a class="button" id="google" href="/api/v1/auth/google/start?returnTo=${encodeURIComponent(safeReturnTo)}">Continue with Google</a></p><p class="muted">New to JobPilot? Continuing with Google creates an account, and means you agree to the <a href="/terms">terms</a> and <a href="/privacy">privacy policy</a>. Or use your email and password.</p>`
    : '';
  const body = `<div class="eyebrow">JobPilot · Account</div><h1>Welcome back.</h1>
<p>Sign in with your verified JobPilot account to continue.</p>
${errorMessage ? `<p class="error" role="alert">${escapeHtml(errorMessage)}</p>` : ''}${google}
<form id="login"><label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<button id="submit" type="submit">Sign in</button> <a href="/reset-password">Forgot password?</a></form><div id="status" role="status" aria-live="polite"></div>
<p class="muted">New here? <a href="/signup">Create an account</a> · Not verified yet? <a href="/verify-email">Resend the email</a> · <a href="/launch">Back to URL launcher</a></p>`;
  const script = `const returnTo=${JSON.stringify(safeReturnTo).replace(/</g, '\\u003c')};const form=document.getElementById('login');const button=document.getElementById('submit');const status=document.getElementById('status');form.addEventListener('submit',async(event)=>{event.preventDefault();button.disabled=true;status.textContent='Signing in…';try{const response=await fetch('/api/v1/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:document.getElementById('email').value,password:document.getElementById('password').value})});const result=await response.json();if(!response.ok)throw new Error(result.error?.message||'Sign in failed.');location.assign(returnTo);}catch(error){status.textContent=error instanceof Error?error.message:'Sign in failed.';button.disabled=false;}});`;
  return page(body, script);
}

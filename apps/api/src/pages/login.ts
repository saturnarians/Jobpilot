/** Sign-in page. */
import { authPage, escapeHtml, icon } from './layout.ts';
import { safeReturnTo as safeReturnToPath } from '../http/http.ts';

export interface LoginPageOptions {
  /** Shows "Continue with Google" when Google sign-in is configured. */
  googleEnabled?: boolean;
  /** A short code from a failed Google sign-in, mapped to a fixed message (never echoed raw). */
  error?: string | null;
}

const EYE = 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z';
// Google's "G" keeps its own colours, as their sign-in guidelines require.
export const GOOGLE_LOGO = '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.6 13.3l7.9 6.1C12.4 13.7 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.7 6c4.5-4.2 6.9-10.3 6.9-17.7z"/><path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-3-.8-4.6s.3-3.2.8-4.6l-7.9-6.1C.9 16.6 0 20.2 0 24s.9 7.4 2.6 10.7l7.9-6.1z"/><path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.7-6c-2.1 1.4-4.9 2.3-8.2 2.3-6.3 0-11.6-4.2-13.5-10l-7.9 6.1C6.6 42.6 14.6 48 24 48z"/></svg>';

const GOOGLE_ERRORS: Record<string, string> = {
  google: 'Google sign-in did not complete. Try again.',
  google_off: 'Google sign-in is not switched on yet. Use your email and password.',
  email_unverified: 'Google has not verified that email address, so it cannot be used to sign in.',
  suspended: 'This account is suspended. Contact support if you think this is a mistake.',
};

/** Until Google sign-in is configured, the button stays and leads back to sign in with a short explanation. */
export function googleHref(enabled: boolean | undefined, returnTo: string): string {
  const query = `returnTo=${encodeURIComponent(returnTo)}`;
  return enabled ? `/api/v1/auth/google/start?${query}` : `/login?error=google_off&amp;${query}`;
}

export function renderLoginPage(returnTo: string | null, options: LoginPageOptions = {}): { html: string; nonce: string } {
  const safeReturnTo = safeReturnToPath(returnTo);
  const errorMessage = options.error ? GOOGLE_ERRORS[options.error] ?? GOOGLE_ERRORS.google : '';
  const google = `<a class="button" id="google" href="${googleHref(options.googleEnabled, safeReturnTo)}">${GOOGLE_LOGO}Continue with Google</a><p class="muted">New to JobPilot? Continuing with Google creates an account, and means you agree to the <a href="/terms">terms</a> and <a href="/privacy">privacy policy</a>.</p><p class="auth-or">or</p>`;
  const body = `<h1>Welcome back</h1>
${errorMessage ? `<p class="error" role="alert">${escapeHtml(errorMessage)}</p>` : ''}${google}
<form id="login"><label for="email" class="visually-hidden">Email address</label><input id="email" name="email" type="email" autocomplete="username" placeholder="Email address" required>
<label for="password" class="visually-hidden">Password</label><div class="auth-password"><input id="password" name="password" type="password" autocomplete="current-password" placeholder="Password" required><button type="button" id="show-password" aria-label="Show password" aria-pressed="false">${icon(EYE)}</button></div>
<p class="auth-forgot"><a href="/reset-password">Forgot password?</a></p>
<button id="submit" type="submit">Continue with email</button></form><div id="status" role="status" aria-live="polite"></div>
<p class="muted">New to JobPilot? <a href="/signup">Create an account</a> · Not verified yet? <a href="/verify-email">Resend the email</a></p>`;
  const script = `const returnTo=${JSON.stringify(safeReturnTo).replace(/</g, '\\u003c')};const form=document.getElementById('login');const password=document.getElementById('password');document.getElementById('show-password').addEventListener('click',(event)=>{const show=password.type==='password';password.type=show?'text':'password';event.currentTarget.setAttribute('aria-pressed',String(show));event.currentTarget.setAttribute('aria-label',show?'Hide password':'Show password');});const button=document.getElementById('submit');const status=document.getElementById('status');form.addEventListener('submit',async(event)=>{event.preventDefault();button.disabled=true;status.textContent='Signing in…';try{const response=await fetch('/api/v1/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:document.getElementById('email').value,password:password.value})});const result=await response.json();if(!response.ok)throw new Error(result.error?.message||'Sign in failed.');location.assign(returnTo);}catch(error){status.textContent=error instanceof Error?error.message:'Sign in failed.';button.disabled=false;}});`;
  return authPage(body, script, 'Sign in');
}

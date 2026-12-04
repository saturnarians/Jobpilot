/** Hand-off page after Google sign-in. */
import { escapeHtml, page } from './layout.ts';

/**
 * The session cookie is SameSite=Strict, and a browser does not send it on a navigation that started on
 * another site (Google's redirect). So the callback answers with this same-origin page, which then moves on:
 * that second navigation is same-site and carries the new session. No script is needed.
 */
export function renderSignedInPage(target: string): { html: string; nonce: string } {
  const href = escapeHtml(target);
  const built = page(`<div class="eyebrow">JobPilot · Account</div><h1>Signed in.</h1>
<p>Taking you back… <a href="${href}">Continue</a> if nothing happens.</p>`, '');
  return { ...built, html: built.html.replace('<head>', `<head><meta http-equiv="refresh" content="0;url=${href}">`) };
}

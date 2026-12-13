/** Shared page shell: HTML escaping, the per-response CSP nonce and the common layout. */
import { randomBytes } from 'node:crypto';
import { themeStylesheet } from '../http/theme-assets.ts';
import { supportScript } from '../http/support-mode.ts';
import { replayLoader, replayMarkup } from '../http/replay.ts';

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

export function page(body: string, script: string, title = 'Instant Apply'): { html: string; nonce: string } {
  const nonce = cryptoNonce();
  const replay = replayMarkup();
  const loader = replayLoader(nonce);
  return {
    nonce,
    html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>JobPilot · ${escapeHtml(title)}</title>
<link rel="stylesheet" href="${themeStylesheet.href}"></head><body><main>${body}</main>${replay.banner}
<footer class="site-footer"><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a>${replay.footer}</footer><script nonce="${nonce}">${supportScript}
${script}</script>${loader ? `<script nonce="${nonce}">${loader}</script>` : ''}</body></html>`,
  };
}

export function cryptoNonce(): string {
  // Nonce is only a CSP allowance for this one generated page response.
  return randomBytes(18).toString('hex');
}

/** Shared page shell: HTML escaping, the per-response CSP nonce and the common layout. */
import { randomBytes } from 'node:crypto';
import { themeStylesheet } from '../http/theme-assets.ts';

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

export function page(body: string, script: string): { html: string; nonce: string } {
  const nonce = cryptoNonce();
  return {
    nonce,
    html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>JobPilot · Instant Apply</title>
<link rel="stylesheet" href="${themeStylesheet.href}"></head><body><main>${body}</main><script nonce="${nonce}">${script}</script></body></html>`,
  };
}

export function cryptoNonce(): string {
  // Nonce is only a CSP allowance for this one generated page response.
  return randomBytes(18).toString('hex');
}

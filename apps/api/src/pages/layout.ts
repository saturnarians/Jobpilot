/** Shared page shell: HTML escaping, the per-response CSP nonce and the common layout. */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { themeStylesheet } from '../http/theme-assets.ts';
import { THEME_COLOR } from '../http/pwa.ts';
import { supportScript } from '../http/support-mode.ts';
import { replayLoader, replayMarkup } from '../http/replay.ts';

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

const icon = (path: string) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
const NAV = [
  ['/dashboard', 'Dashboard', 'M4 4h7v7H4zM13 4h7v4h-7zM13 11h7v9h-7zM4 14h7v6H4z'],
  ['/jobs', 'Find jobs', 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l5 5'],
  ['/jobs/chat', 'Search chat', 'M4 5h16v11H9l-5 4z'],
  ['/launch', 'Analyse a job', 'M5 3h10l4 4v14H5zM9 11h6M9 15h6'],
  ['/prepare', 'Instant preparation', 'M13 3 5 14h6l-1 7 8-11h-6z'],
  ['/resume', 'Resume', 'M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 21c0-4 4-6 8-6s8 2 8 6'],
  ['/account', 'Account', 'M4 7h9M17 7h3M4 17h3M11 17h9M13 5v4M7 15v4'],
] as const;

/** Sidebar for the signed-in app pages. The Admin link stays hidden until the page knows the user's role. */
function sidebar(current: string): string {
  const links = NAV.map(([href, label, path]) => `<li><a href="${href}"${href === current ? ' aria-current="page"' : ''}>${icon(path)}${label}</a></li>`).join('');
  return `<nav class="sidebar" aria-label="Main"><a class="brand" href="/dashboard">JobPilot</a><ul>${links}<li id="admin-link" hidden><a href="/admin">${icon('M12 3l8 3v6c0 5-4 8-8 9-4-1-8-4-8-9V6z')}Admin</a></li></ul></nav>`;
}

/** `current` (a path in NAV) turns on the wide layout with the sidebar. */
export function page(body: string, script: string, title = 'Instant Apply', current?: string): { html: string; nonce: string } {
  const nonce = cryptoNonce();
  const replay = replayMarkup();
  const loader = replayLoader(nonce);
  return {
    nonce,
    html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>JobPilot · ${escapeHtml(title)}</title>
<link rel="stylesheet" href="${themeStylesheet.href}"><link rel="manifest" href="/assets/manifest.webmanifest"><link rel="icon" href="/assets/icon-192.png"><link rel="apple-touch-icon" href="/assets/icon-192.png"><meta name="theme-color" content="${THEME_COLOR}"></head><body>${current ? `<div class="shell">${sidebar(current)}<main>${body}</main></div>` : `<main>${body}</main>`}${replay.banner}
<footer class="site-footer"><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a>${replay.footer}</footer><script nonce="${nonce}">${supportScript}
navigator.serviceWorker?.register('/sw.js').catch(()=>{});
${script}</script>${loader ? `<script nonce="${nonce}">${loader}</script>` : ''}</body></html>`,
  };
}

/** A page's browser script from a type-checked file in this folder, as plain JavaScript for page(). Read once at startup. */
export function clientScript(file: string): string {
  return stripTypeScriptTypes(readFileSync(new URL(file, import.meta.url), 'utf8'));
}

export function cryptoNonce(): string {
  // Nonce is only a CSP allowance for this one generated page response.
  return randomBytes(18).toString('hex');
}

/** Shared page shell: HTML escaping, the per-response CSP nonce and the common layout. */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { themeStylesheet } from '../http/theme-assets.ts';
import { DARK_THEME_COLOR, THEME_COLOR } from '../http/pwa.ts';
import { supportScript } from '../http/support-mode.ts';
import { replayLoader, replayMarkup } from '../http/replay.ts';

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

const icon = (path: string) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
const NAV = [
  ['', [
    ['/dashboard', 'Overview', 'M4 4h7v7H4zM13 4h7v4h-7zM13 11h7v9h-7zM4 14h7v6H4z'],
    ['/queue', 'Queue', 'M4 6h16M4 12h16M4 18h10'],
    ['/applications', 'Applications', 'M4 8h16v11H4zM9 8V5h6v3'],
    ['/form-fills', 'Form fills', 'M5 3h14v18H5zM9 8h6M9 12h6M9 16h3'],
  ]],
  ['Find work', [
    ['/jobs', 'Find jobs', 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l5 5'],
    ['/jobs/chat', 'Search chat', 'M4 5h16v11H9l-5 4z'],
    ['/launch', 'Analyse a job', 'M5 3h10l4 4v14H5zM9 11h6M9 15h6'],
    ['/prepare', 'Instant preparation', 'M13 3 5 14h6l-1 7 8-11h-6z'],
  ]],
  ['Your setup', [
    ['/resume', 'Resume', 'M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 21c0-4 4-6 8-6s8 2 8 6'],
    ['/automation', 'Automation', 'M12 3v4M7 7h10v10H7zM3 12h4M17 12h4M12 17v4'],
    ['/account', 'Account', 'M4 7h9M17 7h3M4 17h3M11 17h9M13 5v4M7 15v4'],
  ]],
] as const;
const ADMIN = ['/admin', 'Admin', 'M12 3l8 3v6c0 5-4 8-8 9-4-1-8-4-8-9V6z'] as const;
const MENU = 'M4 6h16M4 12h16M4 18h16';
/** The phone's bottom bar: the daily pages. Everything else is behind "More", which opens the same sidebar. */
const TABS = ['/dashboard', '/queue', '/jobs', '/applications'];

/**
 * Navigation of the signed-in pages. One sidebar for every size: fixed at the side on a desktop, a native popover on
 * smaller screens (Escape, focus and click-outside come with it). The Admin link stays hidden until SHELL_SCRIPT knows the role.
 */
function navigation(current: string): string {
  const link = ([href, label, path]: readonly [string, string, string]) => `<a href="${href}"${href === current ? ' aria-current="page"' : ''}>${icon(path)}${label}</a>`;
  const groups = NAV.map(([title, links]) => `${title ? `<h2>${title}</h2>` : ''}<ul>${links.map((item) => `<li>${link(item)}</li>`).join('')}${
    title === 'Your setup' ? `<li id="admin-link" hidden>${link(ADMIN)}</li>` : ''}</ul>`).join('');
  const tabs = NAV.flatMap(([, links]) => links.filter(([href]) => TABS.includes(href)))
    .sort((a, b) => TABS.indexOf(a[0]) - TABS.indexOf(b[0])).map(link).join('');
  return `<a class="skip-link" href="#content">Skip to content</a>
<header class="topbar"><a class="brand" href="/dashboard">JobPilot</a><button type="button" class="secondary" popovertarget="menu">${icon(MENU)}Menu</button></header>
<nav class="tabbar" aria-label="Main">${tabs}<button type="button" popovertarget="menu">${icon(MENU)}More</button></nav>
<nav id="menu" class="sidebar" popover aria-label="All pages"><a class="brand" href="/dashboard">JobPilot</a>${groups}</nav>`;
}

const SHELL_SCRIPT = `fetch('/api/v1/auth/me').then((response)=>response.ok?response.json():null).then((me)=>{if(me)document.getElementById('admin-link').hidden=me.data.role==='USER';}).catch(()=>{});
document.querySelector('.subnav [aria-current]')?.scrollIntoView({block:'nearest',inline:'center'});`;

/** `current` (a path in NAV, or any other path for a page that is not in it) turns on the wide layout with the navigation. */
export function page(body: string, script: string, title = 'Instant Apply', current?: string): { html: string; nonce: string } {
  const nonce = cryptoNonce();
  const replay = replayMarkup();
  const loader = replayLoader(nonce);
  return {
    nonce,
    html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>JobPilot · ${escapeHtml(title)}</title>
<link rel="stylesheet" href="${themeStylesheet.href}"><link rel="manifest" href="/assets/manifest.webmanifest"><link rel="icon" href="/assets/icon-192.png"><link rel="apple-touch-icon" href="/assets/icon-192.png"><meta name="theme-color" media="(prefers-color-scheme: dark)" content="${DARK_THEME_COLOR}"><meta name="theme-color" content="${THEME_COLOR}"></head><body>${current ? `<div class="shell">${navigation(current)}<main id="content" tabindex="-1">${body}</main></div>` : `<main>${body}</main>`}${replay.banner}
<footer class="site-footer"><a href="/privacy">Privacy</a> · <a href="/terms">Terms</a>${replay.footer}</footer><script nonce="${nonce}">${supportScript}${current ? SHELL_SCRIPT : ''}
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

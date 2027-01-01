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

export const icon = (path: string) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
const MORE = 'More tools';
const SETTINGS = 'Settings';
// Groups in order: the daily pages, More tools (folded), then Settings (Account, Automation and Log out) at the
// bottom, where people look for them on a phone. The same sidebar is used on every screen size.
const NAV = [
  ['Your workspace', [
    ['/dashboard', 'Overview', 'M4 4h7v7H4zM13 4h7v4h-7zM13 11h7v9h-7zM4 14h7v6H4z'],
    ['/jobs', 'Find jobs', 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l5 5'],
    ['/opportunities', 'Opportunities', 'M12 4 2 9l10 5 10-5zM6 11v5c3 2 9 2 12 0v-5'],
    ['/queue', 'Queue', 'M4 6h16M4 12h16M4 18h10'],
    ['/applications', 'Applications', 'M4 8h16v11H4zM9 8V5h6v3'],
    ['/form-fills', 'Form fills', 'M5 3h14v18H5zM9 8h6M9 12h6M9 16h3'],
    ['/resume', 'Resume', 'M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 21c0-4 4-6 8-6s8 2 8 6'],
  ]],
  [MORE, [
    ['/jobs/chat', 'Search chat', 'M4 5h16v11H9l-5 4z'],
    ['/launch', 'Analyse a job', 'M5 3h10l4 4v14H5zM9 11h6M9 15h6'],
    ['/prepare', 'Instant preparation', 'M12 3v4M7 7h10v10H7zM3 12h4M17 12h4M12 17v4'],
  ]],
  [SETTINGS, [
    ['/account', 'Account', 'M4 7h9M17 7h3M4 17h3M11 17h9M13 5v4M7 15v4'],
    ['/automation', 'Automation', 'M13 3 5 14h6l-1 7 8-11h-6z'],
  ]],
] as const;
const ADMIN = ['/admin', 'Admin', 'M12 3l8 3v6c0 5-4 8-8 9-4-1-8-4-8-9V6z'] as const;
const LOG_OUT = 'M10 4H5v16h5M15 8l4 4-4 4M9 12h10';
const MENU = 'M4 6h16M4 12h16M4 18h16';
const SEARCH = 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l5 5';
/** The phone's bottom bar: the daily pages. Everything else is behind "More", which opens the same sidebar. */
const TABS = ['/dashboard', '/queue', '/jobs', '/applications'];

/**
 * Navigation of the signed-in pages. One sidebar for every size: fixed at the side on a desktop, a native popover on
 * smaller screens (Escape, focus and click-outside come with it). The Admin link stays hidden until SHELL_SCRIPT knows the role.
 */
function navigation(current: string): string {
  const link = ([href, label, path]: readonly [string, string, string]) => `<a href="${href}"${href === current ? ' aria-current="page"' : ''}>${icon(path)}${label}</a>`;
  const logOut = `<li><button type="button" id="log-out">${icon(LOG_OUT)}<span role="status">Log out</span></button></li>`;
  const groups = NAV.map(([title, links]) => {
    const items = links.map((item) => `<li>${link(item)}</li>`).join('');
    if (title === MORE) return `<details${links.some(([href]) => href === current) ? ' open' : ''}><summary>${title}</summary><ul>${items}</ul></details>`;
    // Admin sits above Settings, shown only once SHELL_SCRIPT knows the role.
    if (title === SETTINGS) return `<div id="admin-link" hidden><h2>Admin</h2><ul><li>${link(ADMIN)}</li></ul></div><h2>${title}</h2><ul>${items}${logOut}</ul>`;
    return `<h2>${title}</h2><ul>${items}</ul>`;
  }).join('');
  const tabs = NAV.flatMap(([, links]) => links.filter(([href]) => TABS.includes(href)))
    .sort((a, b) => TABS.indexOf(a[0]) - TABS.indexOf(b[0])).map(link).join('');
  return `<a class="skip-link" href="#content">Skip to content</a>
<header class="topbar"><a class="brand" href="/dashboard">JobPilot</a><button id="palette-open" type="button" class="secondary" aria-haspopup="dialog">${icon(SEARCH)}<span>Go to…</span><kbd>Ctrl K</kbd></button><button type="button" class="secondary menu-button" popovertarget="menu">${icon(MENU)}Menu</button></header>
<dialog id="palette" aria-label="Go to a page"><input id="palette-search" type="search" placeholder="Go to…" aria-label="Page name" autocomplete="off"><ul id="palette-list"></ul><p id="palette-none" class="muted" hidden>No page with that name.</p></dialog>
<nav class="tabbar" aria-label="Main">${tabs}<button type="button" popovertarget="menu">${icon(MENU)}More</button></nav>
<nav id="menu" class="sidebar" popover aria-label="All pages"><a class="brand" href="/dashboard">JobPilot</a>${groups}</nav>`;
}

const SHELL_SCRIPT = `fetch('/api/v1/auth/me').then((response)=>response.ok?response.json():null).then((me)=>{if(me)document.getElementById('admin-link').hidden=me.data.role==='USER';}).catch(()=>{});
document.getElementById('log-out').addEventListener('click',async(event)=>{const label=event.currentTarget.querySelector('span');label.textContent='Logging out…';
const response=await fetch('/api/v1/auth/logout',{method:'POST'}).catch(()=>null);if(!response||!response.ok){label.textContent='Could not log out. Try again.';return;}
sessionStorage.removeItem('jobpilot_support');location.replace('/login');});
document.querySelector('.subnav [aria-current]')?.scrollIntoView({block:'nearest',inline:'center'});
{const palette=document.getElementById('palette');const search=document.getElementById('palette-search');const list=document.getElementById('palette-list');
const draw=()=>{const wanted=search.value.trim().toLowerCase();const found=[...document.querySelectorAll('#menu li a')].filter((link)=>!link.closest('[hidden]')&&link.textContent.toLowerCase().includes(wanted));
list.replaceChildren(...found.map((link)=>{const item=document.createElement('li');item.append(link.cloneNode(true));return item;}));document.getElementById('palette-none').hidden=found.length>0;};
const open=()=>{if(palette.open)return;search.value='';draw();palette.showModal();};
document.getElementById('palette-open').addEventListener('click',open);search.addEventListener('input',draw);
search.addEventListener('keydown',(event)=>{if(event.key==='Enter')list.querySelector('a')?.click();});
palette.addEventListener('keydown',(event)=>{if(event.key!=='ArrowDown'&&event.key!=='ArrowUp')return;event.preventDefault();const stops=[search,...list.querySelectorAll('a')];stops[(stops.indexOf(document.activeElement)+(event.key==='ArrowDown'?1:-1)+stops.length)%stops.length].focus();});
palette.addEventListener('click',(event)=>{if(event.target===palette)palette.close();});
document.addEventListener('keydown',(event)=>{if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){event.preventDefault();open();}});}`;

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

const EYE = 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z';

/** A password input with a show/hide button; authPage wires the button. `attributes` go on the input (id, autocomplete, …). */
export const passwordField = (attributes: string) =>
  `<div class="auth-password"><input type="password" ${attributes}><button type="button" aria-label="Show password" aria-pressed="false">${icon(EYE)}</button></div>`;

const PASSWORD_TOGGLE = `for(const button of document.querySelectorAll('.auth-password button'))button.addEventListener('click',()=>{const input=button.previousElementSibling;const show=input.type==='password';input.type=show?'text':'password';button.setAttribute('aria-pressed',String(show));button.setAttribute('aria-label',show?'Hide password':'Show password');});`;

/** Signed-out account pages (sign in, sign up, verify, reset): the logo above one centred card. */
export function authPage(body: string, script: string, title: string): { html: string; nonce: string } {
  return page(`<div class="auth"><a class="auth-brand" href="/"><img src="/assets/icon-192.png" alt="" width="40" height="40">JobPilot</a><div class="auth-card">${body}</div></div>`, PASSWORD_TOGGLE + script, title);
}

/** A page's browser script from a type-checked file in this folder, as plain JavaScript for page(). Read once at startup. */
export function clientScript(file: string): string {
  return stripTypeScriptTypes(readFileSync(new URL(file, import.meta.url), 'utf8'));
}

export function cryptoNonce(): string {
  // Nonce is only a CSP allowance for this one generated page response.
  // base64, not hex: hex often has a run of 12 digits, which the CI security scan reads as a card number.
  return randomBytes(18).toString('base64');
}

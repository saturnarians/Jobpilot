/**
 * Makes JobPilot installable on a phone or computer (docs/features/pwa.md): the manifest, its icons, and a service
 * worker whose only job is to show an "offline" page. Pages hold personal data, so it stores none of them: just the
 * offline page and the stylesheet. While online it leaves every request alone, so the SameSite=Strict session cookie
 * and sign-in redirects work exactly as without it.
 */
import { readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { themeStylesheet } from './theme-assets.ts';

const icon = (size: number) => readFileSync(new URL(`../../../../packages/theme/icons/icon-${size}.png`, import.meta.url));
// --jp-color-bg in packages/theme/tokens.css: a manifest cannot read CSS variables.
export const THEME_COLOR = '#f4f7fc';

const manifest = {
  id: '/', name: 'JobPilot', short_name: 'JobPilot', description: 'Find jobs, prepare applications and track them.', lang: 'en',
  start_url: '/dashboard', scope: '/', display: 'standalone', background_color: THEME_COLOR, theme_color: THEME_COLOR,
  icons: [
    { src: '/assets/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/assets/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/assets/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
};

// shortcut: shows the offline page only when the device has no network; if JobPilot itself is down the browser's own error page shows.
const serviceWorker = `const CACHE='jobpilot-offline-${themeStylesheet.hash}';const PAGE='/offline';const STYLES='${themeStylesheet.href}';
self.addEventListener('install',(event)=>event.waitUntil(caches.open(CACHE).then((cache)=>cache.addAll([PAGE,STYLES])).then(()=>self.skipWaiting())));
self.addEventListener('activate',(event)=>event.waitUntil(caches.keys().then((names)=>Promise.all(names.filter((name)=>name!==CACHE).map((name)=>caches.delete(name)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',(event)=>{const request=event.request;if(navigator.onLine||request.method!=='GET')return;
if(request.mode==='navigate')event.respondWith(fetch(request).catch(()=>caches.match(PAGE)));
else if(request.url===self.location.origin+STYLES)event.respondWith(caches.match(STYLES).then((hit)=>hit||fetch(request)));});`;

const FILES: Record<string, { type: string; body: string | Buffer; cache: string }> = {
  '/assets/manifest.webmanifest': { type: 'application/manifest+json', body: JSON.stringify(manifest), cache: 'public, max-age=86400' },
  '/assets/icon-192.png': { type: 'image/png', body: icon(192), cache: 'public, max-age=86400' },
  '/assets/icon-512.png': { type: 'image/png', body: icon(512), cache: 'public, max-age=86400' },
  '/sw.js': { type: 'text/javascript; charset=utf-8', body: serviceWorker, cache: 'no-cache' },
};

/** Sends one of the files above; false when the path is not one of them. */
export function sendPwaFile(response: ServerResponse, path: string): boolean {
  const file = Object.hasOwn(FILES, path) ? FILES[path] : undefined;
  if (!file) return false;
  response.writeHead(200, { 'content-type': file.type, 'cache-control': file.cache, 'x-content-type-options': 'nosniff' });
  response.end(file.body);
  return true;
}

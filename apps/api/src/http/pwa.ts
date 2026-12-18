/**
 * Makes JobPilot installable on a phone or computer (docs/features/pwa.md): the manifest and its icons. There is no
 * service worker on purpose: even one that ignores requests made the browser drop uploads sent while leaving a page.
 */
import { readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';

const icon = (size: number) => readFileSync(new URL(`../../../../packages/theme/icons/icon-${size}.png`, import.meta.url));
// --jp-color-bg in packages/theme/tokens.css, light and dark: neither a manifest nor a meta tag can read CSS variables.
export const THEME_COLOR = '#f4f7fc';
export const DARK_THEME_COLOR = '#0b1220';

const manifest = {
  id: '/', name: 'JobPilot', short_name: 'JobPilot', description: 'Find jobs, prepare applications and track them.', lang: 'en',
  start_url: '/dashboard', scope: '/', display: 'standalone', background_color: THEME_COLOR, theme_color: THEME_COLOR,
  icons: [
    { src: '/assets/icon-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/assets/icon-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/assets/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
};

const FILES: Record<string, { type: string; body: string | Buffer }> = {
  '/assets/manifest.webmanifest': { type: 'application/manifest+json', body: JSON.stringify(manifest) },
  '/assets/icon-192.png': { type: 'image/png', body: icon(192) },
  '/assets/icon-512.png': { type: 'image/png', body: icon(512) },
};

/** Sends one of the files above; false when the path is not one of them. */
export function sendPwaFile(response: ServerResponse, path: string): boolean {
  const file = Object.hasOwn(FILES, path) ? FILES[path] : undefined;
  if (!file) return false;
  response.writeHead(200, { 'content-type': file.type, 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' });
  response.end(file.body);
  return true;
}

/**
 * Serves the page theme as one stylesheet, built once at startup, in cascade order (later wins):
 *   1. packages/theme/tokens.css        design tokens (:root variables)
 *   2. packages/theme/jobpilot.css      page styles, inside @layer components
 *   3. packages/theme/dist/tailwind-pages.css  Tailwind utilities used in the page templates, inside
 *      @layer utilities (present after `pnpm theme:build`), so a Tailwind class beats the page styles
 *   4. JOBPILOT_THEME_CSS               optional operator override, un-layered, so it beats everything
 *
 * The URL carries a hash of the content (/assets/jobpilot.css?v=…), so browsers may cache it for a year: any
 * change, including a new override file, produces a new URL on the next restart.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { ServerResponse } from 'node:http';

const THEME_DIR = new URL('../../../../packages/theme/', import.meta.url);
const MAX_OVERRIDE_BYTES = 256 * 1024;

export interface ThemeStylesheet { css: string; hash: string; href: string }

export function buildThemeStylesheet(overridePath = process.env.JOBPILOT_THEME_CSS?.trim() || undefined,
  tailwindBuild: URL | null = new URL('dist/tailwind-pages.css', THEME_DIR)): ThemeStylesheet {
  const parts = [
    // Declaring the order first fixes it, whichever layer appears first below.
    '@layer theme, base, components, utilities;',
    readFileSync(new URL('tokens.css', THEME_DIR), 'utf8'),
    `@layer components {\n${readFileSync(new URL('jobpilot.css', THEME_DIR), 'utf8')}\n}`,
  ];
  if (tailwindBuild && existsSync(tailwindBuild)) parts.push(readFileSync(tailwindBuild, 'utf8'));
  if (overridePath) {
    // Fail at startup, not on the first page view, when the configured override is unusable.
    if (!isAbsolute(overridePath)) throw new Error('JOBPILOT_THEME_CSS must be an absolute path to a .css file.');
    if (!overridePath.endsWith('.css')) throw new Error('JOBPILOT_THEME_CSS must point to a .css file.');
    const size = statSync(overridePath).size;
    if (size > MAX_OVERRIDE_BYTES) throw new Error(`JOBPILOT_THEME_CSS is ${size} bytes; the limit is ${MAX_OVERRIDE_BYTES}.`);
    parts.push(`/* Operator theme override: JOBPILOT_THEME_CSS */\n${readFileSync(overridePath, 'utf8')}`);
  }
  const css = parts.join('\n');
  const hash = createHash('sha256').update(css).digest('hex').slice(0, 16);
  return { css, hash, href: `/assets/jobpilot.css?v=${hash}` };
}

export const themeStylesheet = buildThemeStylesheet();

export function sendThemeStylesheet(response: ServerResponse, requestedVersion: string | null, ifNoneMatch: string | undefined): void {
  const etag = `"${themeStylesheet.hash}"`;
  response.setHeader('content-type', 'text/css; charset=utf-8');
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('etag', etag);
  // Only the current hashed URL is immutable; an old or missing version must be revalidated.
  response.setHeader('cache-control', requestedVersion === themeStylesheet.hash ? 'public, max-age=31536000, immutable' : 'no-cache');
  if (ifNoneMatch === etag) { response.statusCode = 304; response.end(); return; }
  response.statusCode = 200;
  response.end(themeStylesheet.css);
}

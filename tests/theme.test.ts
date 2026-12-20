import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DARK_THEME_COLOR, THEME_COLOR } from '../apps/api/src/http/pwa.ts';
import { buildThemeStylesheet } from '../apps/api/src/http/theme-assets.ts';

const theme = (file: string) => readFileSync(new URL(`../packages/theme/${file}`, import.meta.url), 'utf8');
const definedTokens = new Set([...theme('tokens.css').matchAll(/(--jp-[a-z0-9-]+)\s*:/g)].map((match) => match[1]));

test('every token used by the page styles and the Tailwind mapping is defined in tokens.css', () => {
  for (const file of ['jobpilot.css', 'tailwind-theme.css']) {
    for (const [, name] of theme(file).matchAll(/var\((--jp-[a-z0-9-]+)\)/g)) assert.ok(definedTokens.has(name!), `${file} uses undefined ${name}`);
  }
  // And every token is reachable from Tailwind, so the two styling routes never drift apart.
  const mapped = new Set([...theme('tailwind-theme.css').matchAll(/var\((--jp-[a-z0-9-]+)\)/g)].map((match) => match[1]));
  for (const name of definedTokens) assert.ok(mapped.has(name), `${name} has no Tailwind utility in tailwind-theme.css`);
});

test('the browser bar colors are the light and dark page backgrounds', () => {
  assert.deepEqual([...theme('tokens.css').matchAll(/--jp-color-bg: (#[0-9a-f]+)/g)].map((match) => match[1]), [THEME_COLOR, DARK_THEME_COLOR]);
});

test('page styles contain no raw colors outside tokens (except Google\'s fixed button colors)', () => {
  const withoutGoogle = theme('jobpilot.css').replace(/a#google\s*\{[^}]*\}/g, '');
  // Only declaration values (after a colon), so ID selectors such as #add-fact are not mistaken for colors.
  const values = [...withoutGoogle.matchAll(/:\s*([^;{}]+)/g)].map((match) => match[1]!).join(' ');
  assert.deepEqual(values.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/g) ?? [], []);
});

test('font sizes, corners and the common spacing come from tokens', () => {
  const css = theme('jobpilot.css');
  const spacing = new Set([...theme('tokens.css').matchAll(/--jp-space-\d+: (\d+px)/g)].map((match) => match[1]!));
  assert.equal(spacing.size, 11);
  const raw: string[] = [];
  for (const [whole, property, value] of css.matchAll(/(?<=[\s{;])([a-z-]+):\s*([^;{}]+)/g)) {
    if (/^(font|font-size|border-radius)$/.test(property!) && /\d(px|r?em)\b/.test(value!)) raw.push(whole);
    // Inside clamp() and calc() a size is a limit or a sum, not a step of the scale.
    if (/^(padding|margin|gap|row-gap|column-gap)(-|$)/.test(property!) && value!.replace(/(clamp|calc)\([^)]*\)/g, '').match(/(?<![\w.-])\d+px/g)?.some((size) => spacing.has(size))) raw.push(whole);
  }
  assert.deepEqual(raw, [], 'use var(--jp-text-…), var(--jp-radius…) or var(--jp-space-…)');
});

test('page templates use no inline style attributes (the CSP allows only the served stylesheet)', () => {
  const pages = new URL('../apps/api/src/pages/', import.meta.url);
  for (const file of readdirSync(pages).filter((name) => name.endsWith('.ts'))) {
    assert.doesNotMatch(readFileSync(new URL(file, pages), 'utf8'), /\sstyle=["'`]|<style[\s>]/, `${file} has inline styles`);
  }
});

test('stylesheet order: tokens, page styles in a layer, Tailwind, then the operator override last', () => {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-theme-'));
  const tailwind = join(directory, 'tailwind-pages.css');
  writeFileSync(tailwind, '@layer utilities { .bg-jp-accent { background-color: var(--jp-color-accent); } }');
  const override = join(directory, 'brand.css');
  writeFileSync(override, ':root { --jp-color-accent: #ff7a00; }');

  const plain = buildThemeStylesheet(undefined, null);
  const full = buildThemeStylesheet(override, new URL(`file://${tailwind}`));
  assert.ok(plain.css.startsWith('@layer theme, base, components, utilities;'));
  const at = (text: string) => full.css.indexOf(text);
  assert.ok(at('--jp-color-accent: #1259d6') < at('@layer components {'));
  assert.ok(at('@layer components {') < at('.bg-jp-accent'));
  assert.ok(at('.bg-jp-accent') < at('--jp-color-accent: #ff7a00'), 'override comes last, un-layered, so it wins');
  assert.notEqual(full.hash, plain.hash, 'any change produces a new cache-busting URL');
  assert.match(full.href, /^\/assets\/jobpilot\.css\?v=[0-9a-f]{16}$/);
});

test('a bad override fails at startup with a clear message', () => {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-theme-'));
  assert.throws(() => buildThemeStylesheet('relative/brand.css', null), /absolute path/);
  writeFileSync(join(directory, 'brand.txt'), '');
  assert.throws(() => buildThemeStylesheet(join(directory, 'brand.txt'), null), /\.css file/);
  writeFileSync(join(directory, 'huge.css'), 'a'.repeat(300 * 1024));
  assert.throws(() => buildThemeStylesheet(join(directory, 'huge.css'), null), /limit/);
  assert.throws(() => buildThemeStylesheet(join(directory, 'missing.css'), null), /ENOENT/);
});

test('Tailwind compiles the shared theme: utilities read the same variables, opacity modifiers work', () => {
  const directory = mkdtempSync(join(tmpdir(), 'jobpilot-tailwind-'));
  writeFileSync(join(directory, 'sample.html'), '<div class="bg-jp-accent text-jp-on-accent rounded-jp-card shadow-jp-card font-jp max-w-jp-page text-jp-danger/50 text-jp-md p-jp-7"></div>');
  const root = new URL('..', import.meta.url).pathname;
  writeFileSync(join(directory, 'in.css'), `@import "${root}packages/theme/tailwind.css";\n@source "${directory}/sample.html";\n`);
  execFileSync(join(root, 'node_modules/.bin/tailwindcss'), ['-i', join(directory, 'in.css'), '-o', join(directory, 'out.css')], { cwd: directory, stdio: 'pipe' });
  const css = readFileSync(join(directory, 'out.css'), 'utf8');
  const rule = (selector: string) => new RegExp(`\\.${selector} \\{[^}]*var\\(--jp-`).test(css);
  for (const selector of ['bg-jp-accent', 'text-jp-on-accent', 'rounded-jp-card', 'shadow-jp-card', 'font-jp', 'max-w-jp-page', 'text-jp-md', 'p-jp-7']) assert.ok(rule(selector), `${selector} uses a token`);
  assert.match(css, /color-mix\(in oklab, var\(--jp-color-danger\) 50%, transparent\)/);
  assert.match(css, /--jp-color-accent: #1259d6/, 'tokens are included');

  // The pages build has no reset (preflight), which would restyle the existing pages.
  execFileSync(join(root, 'node_modules/.bin/tailwindcss'), ['-i', join(root, 'packages/theme/tailwind-pages.css'), '-o', join(directory, 'pages.css')], { cwd: root, stdio: 'pipe' });
  const pages = readFileSync(join(directory, 'pages.css'), 'utf8');
  assert.doesNotMatch(pages, /border: 0 solid|@layer base/);
});

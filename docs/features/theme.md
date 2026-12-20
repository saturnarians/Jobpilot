# Theme: change the look with CSS or Tailwind

All page styling lives in `packages/theme/`. Every color, font size, corner, common spacing step, font and width is a CSS
variable in **`tokens.css`**. Plain CSS and Tailwind both read those variables, so you change a value once.

| File | What it is |
|---|---|
| `tokens.css` | The design tokens (`--jp-color-accent`, `--jp-radius`, …). **Edit here to restyle everything.** |
| `jobpilot.css` | Page styles. Uses only `var(--jp-…)`, never raw colors, font sizes, corners or common spacing (a test enforces this). |
| `tailwind-theme.css` | Maps each token to Tailwind v4 utilities (`bg-jp-accent`, `rounded-jp-card`, …). |
| `tailwind.css` | Full Tailwind with the theme, for a new Tailwind front end. |
| `tailwind-pages.css` | Tailwind utilities for the server-rendered pages: no reset, only classes used in `apps/api/src/pages`. |

Sizes run from small to large:

- **Font sizes:** `--jp-text-2xs` (11px) to `--jp-text-7xl` (30px), and `--jp-text-title-sm`, `-title` and `-title-lg`,
  which grow with the screen. Keep `--jp-text-xl` at 16px or more: form fields use it, and below that iPhones zoom in.
- **Corners:** `--jp-radius-xs`, `-sm`, `--jp-radius`, `-card`, `-button` and `-pill` (chips, badges, bars).
- **Spacing:** `--jp-space-1` (4px) to `--jp-space-11` (32px), for padding, margins and gaps. A size used only once or
  twice, such as room left for the sidebar, stays in `jobpilot.css`, like position and layout.

The browser extension has its own styles in `apps/extension`, and emails carry theirs inline (`packages/email`).

The server combines them into one file, `/assets/jobpilot.css?v=<content hash>`, cached for a year. Any change
gives a new URL, so browsers never show a stale theme. Later entries win:

1. `tokens.css`
2. `jobpilot.css`, inside `@layer components`
3. `dist/tailwind-pages.css`, inside `@layer utilities`, so a Tailwind class beats the page styles
4. your `JOBPILOT_THEME_CSS` override, un-layered, so it beats everything

## Option 1: plain CSS, no rebuild (good for production)

Create a file that redefines any tokens, and point the server at it:

```css
/* /etc/jobpilot/brand.css */
:root {
  --jp-color-accent: #ff7a00;
  --jp-color-accent-soft: #ffb066;
  --jp-color-bg-glow: #4a2a10;
}
```

```bash
JOBPILOT_THEME_CSS=/etc/jobpilot/brand.css pnpm dev   # absolute path, .css, at most 256 KB
```

Restart to apply it. A bad path stops startup with a clear message instead of serving an unstyled site.

With Docker (`deploy/compose.production.yml`), mount the file and set the variable for the `api` service:

```yaml
    volumes:
      - ./brand.css:/app/theme/brand.css:ro
    environment:
      JOBPILOT_THEME_CSS: /app/theme/brand.css
```

The override can also add rules (`h1 { letter-spacing: -0.02em; }`), not just tokens.

**Dark mode** follows the device setting: `tokens.css` redefines the colors under `prefers-color-scheme: dark`. An
override in plain `:root` applies to light and dark alike, so a brand file that sets backgrounds or text needs a second
`@media (prefers-color-scheme: dark)` block.

**One dark look for everyone** is only tokens. This is the look JobPilot had before the light default:

```css
:root {
  color-scheme: dark;
  --jp-color-bg: #100d18; --jp-color-bg-glow: #35204f; --jp-color-surface: #ffffff0b;
  --jp-color-border: #ffffff20; --jp-color-text: #f7f3ff; --jp-color-text-body: #c8c0d4;
  --jp-color-text-muted: #a79db4; --jp-color-label: #bda7dc; --jp-color-field: #171220;
  --jp-color-field-border: #665879; --jp-color-field-text: #ffffff; --jp-color-accent: #b28aff;
  --jp-color-accent-soft: #c6a8ff; --jp-color-on-accent: #1a1026; --jp-color-focus: #ffffff;
  --jp-color-success: #8ee6a8; --jp-color-warning: #ffb38a; --jp-color-danger: #ff5d7a;
  --jp-shadow-card: 0 24px 90px #00000088;
}
```

## Option 2: change the defaults in the repo

Edit `packages/theme/tokens.css`. Both the page styles and every Tailwind utility follow. If you have run `pnpm theme:build` before, run it again: its output holds a copy of the tokens, and the old copy would win.

## Option 3: Tailwind classes

In the server pages, use the utilities in a template, e.g. `<section class="rounded-jp-card bg-jp-surface p-6">`, then:

```bash
pnpm theme:build    # writes packages/theme/dist/tailwind-pages.css (git-ignored); restart pnpm dev
pnpm theme:watch    # rebuild on every template change while you work
```

The production Docker image runs `theme:build` itself (stage `theme-build`).

In a new Tailwind front end (for example a future Next.js dashboard), `@import ".../packages/theme/tailwind.css";`.
`@theme inline` makes each utility emit `var(--jp-…)` rather than a copied value. That is why a runtime
override recolors Tailwind classes too. Opacity modifiers work: `bg-jp-accent/20`.

## Security

Pages allow styles only from the server (`style-src 'self'`). `'unsafe-inline'` has been removed, so injected
`<style>` tags and `style="…"` attributes are ignored by the browser. Templates must use classes; a test
rejects inline styles.

## Trade-offs

- **One combined stylesheet, not separate files.** One request and one cache entry. The cost is that
  everything is re-downloaded when anything changes, which happens only on a deploy or theme change.
- **Tailwind for pages is opt-in at build time.** The server never runs Tailwind at runtime, and without
  `theme:build` the pages still look complete, because only extra utilities are missing.
- **The override is trusted operator input.** It is read from the server's disk, never from users.

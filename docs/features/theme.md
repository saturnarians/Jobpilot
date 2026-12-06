# Theme: change the look with CSS or Tailwind

All page styling lives in `packages/theme/`. Every color, radius, font and width is a CSS variable in
**`tokens.css`**. Plain CSS and Tailwind both read those variables, so you change a value once.

| File | What it is |
|---|---|
| `tokens.css` | The design tokens (`--jp-color-accent`, `--jp-radius`, …). **Edit here to restyle everything.** |
| `jobpilot.css` | Page styles. Uses only `var(--jp-…)`, never raw colors (a test enforces this). |
| `tailwind-theme.css` | Maps each token to Tailwind v4 utilities (`bg-jp-accent`, `rounded-jp-card`, …). |
| `tailwind.css` | Full Tailwind with the theme, for a new Tailwind front end. |
| `tailwind-pages.css` | Tailwind utilities for the server-rendered pages: no reset, only classes used in `apps/api/src/pages`. |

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

**A light theme** is only tokens:

```css
:root {
  color-scheme: light;
  --jp-color-bg: #f7f5fb; --jp-color-bg-glow: #e6dcff; --jp-color-surface: #ffffff;
  --jp-color-border: #1a102620; --jp-color-text: #1a1026; --jp-color-text-body: #3d3450;
  --jp-color-text-muted: #6b6180; --jp-color-label: #5b3fa0; --jp-color-field: #ffffff;
  --jp-color-field-border: #c9bfdc; --jp-color-field-text: #1a1026; --jp-color-accent: #6d3fe0;
  --jp-color-accent-soft: #5b2fd0; --jp-color-on-accent: #ffffff; --jp-color-focus: #1a1026;
  --jp-shadow-card: 0 18px 60px #1a102618;
}
```

## Option 2: change the defaults in the repo

Edit `packages/theme/tokens.css`. Both the page styles and every Tailwind utility follow.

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

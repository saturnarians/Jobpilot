# Installing JobPilot as an app (PWA)

JobPilot can be installed from the browser and then opens in its own window, with its own icon.

- **Android (Chrome)**: menu → *Install app* (or *Add to Home screen*).
- **iPhone/iPad (Safari)**: Share → *Add to Home Screen*.
- **Computer (Chrome, Edge)**: the install icon in the address bar.

It needs HTTPS (or `localhost`). Pages still come from the server, so it needs a connection. The Chrome extension does not run on phones.

## How it works

`apps/api/src/http/pwa.ts` serves `/assets/manifest.webmanifest`, the icons (`packages/theme/icons/`) and `/sw.js`; every page links them.

- **The service worker stores no personal data**: only the `/offline` page and the stylesheet. Do not add pages or API answers to its cache: they would stay on a shared device after sign-out.
- **While online it does not touch any request**, so the `SameSite=Strict` session cookie and Google sign-in behave as without it.
- A theme change gives the cache a new name; the old one is deleted.

Not built: offline use, push notifications, an install button inside JobPilot.

Rebranding: replace the two PNGs (keep the drawing inside the middle 80%, Android crops the edges) and `THEME_COLOR`.

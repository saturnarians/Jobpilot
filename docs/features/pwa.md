# Installing JobPilot as an app (PWA)

JobPilot can be installed from the browser and then opens in its own window, with its own icon.

- **Android (Chrome)**: menu → *Install app* (or *Add to Home screen*).
- **iPhone/iPad (Safari)**: Share → *Add to Home Screen*.
- **Computer (Chrome, Edge)**: the install icon in the address bar.

It needs HTTPS (or `localhost`). Pages still come from the server, so it needs a connection. The Chrome extension does not run on phones.

## How it works

`apps/api/src/http/pwa.ts` serves `/assets/manifest.webmanifest` and the icons (`packages/theme/icons/`); every page links them.

**There is no service worker, on purpose.** Browsers do not need one to install an app. One was tried that only showed an
offline page and ignored every other request. On a slow machine the browser then lost uploads sent while leaving a page
(8 of 16 runs of `tests/session-replay.browser.integration.test.ts` on two CPU cores, against 0 of 16 without it). Before adding one for offline
use or push notifications, repeat that measurement, and never store pages or API answers: they hold personal data and
would stay on a shared device after sign-out.

Not built: offline use, push notifications, an install button inside JobPilot.

Rebranding: replace the two PNGs (keep the drawing inside the middle 80%, Android crops the edges), `THEME_COLOR` and `DARK_THEME_COLOR`.

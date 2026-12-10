# Session replay (PostHog)

Watch how people use JobPilot's pages: where they hesitate, what they click that does nothing, where a page breaks. Off unless you set a key, and then **only for people who press *Allow recordings*** on the banner.

## Why PostHog

Open source (MIT/Apache), a free tier of **5,000 recordings a month**, an EU region, and input masking built in. The self-hosted alternative, OpenReplay, keeps recordings on your own server, but it's a large stack to run and patch; PostHog Cloud is the cheaper start. You can move later: nothing in JobPilot depends on PostHog except the loader in `apps/api/src/http/replay.ts`.

## Turn it on

1. Create a free project at posthog.com (choose **EU Cloud** if your users are in the UK/EU). In *Project settings → Session replay*, switch recording on. Also turn on *Discard client IP data*.
2. Add to `deploy/.env` on your server (works the same on Fedora with Docker):
   ```bash
   JOBPILOT_POSTHOG_KEY=phc_...          # Project settings → Project API key (public, not a secret)
   JOBPILOT_POSTHOG_HOST=https://eu.i.posthog.com
   ```
3. `docker compose up -d` to restart. The privacy policy now has a *Screen recordings* section and lists PostHog; that change is automatic.

## What is and isn't recorded

| Recorded | Never recorded |
|---|---|
| Page layout, element sizes, clicks, scrolling, mouse movement | Any text on the page: every character is replaced with `*` in the browser before sending |
| The page address (e.g. `/jobs`) | Anything typed into a field (masked in the browser) |
| Browser size, rough location from the IP (unless discarded in PostHog settings) | Who the person is: never identified, no email or account id, no person profiles |
| | Admin pages (`/admin…`): the loader doesn't start there |
| | Analytics events: no autocapture, page views, heatmaps or console logs; only the recording itself is allowed out |

Two more guarantees:

- **No outside code runs on the page.** The PostHog script comes from the `posthog-js` npm package and is served by JobPilot itself (`/assets/replay.js`). We use the build that loads nothing else, so the page's Content-Security-Policy still only allows our own scripts. It only adds the PostHog host to where data may be *sent*.
- **No thanks means no.** Consent is checked again each time a batch is about to be sent, so anything buffered before the person changed their mind is dropped, not flushed. *Screen recordings* in the page footer changes the choice at any time.

`tests/session-replay.browser.integration.test.ts` checks all of this in Chrome against a fake PostHog server: nothing is sent before consent; after consent a recording is sent with no page text or typed text in it (including the parts PostHog compresses); only recording events are sent; and after *No thanks* nothing more is sent. It fails if text masking is switched off.

## Trade-offs

- **Masked text makes replays harder to read.** You see the shapes of words, not the words. That's the price of never collecting CV contents. If one screen needs its text visible to debug, don't relax the mask; reproduce it with a test account.
- **Consent banner = fewer recordings.** Many people press *No thanks*. That's expected and fine for finding layout and flow problems.
- **Ad blockers** often block PostHog's host. A reverse proxy on your own domain avoids that, but it means routing third-party traffic through your server; not set up.
- **Free tier limit.** Past 5,000 recordings a month PostHog charges per recording; set a billing limit in PostHog so it can't surprise you.

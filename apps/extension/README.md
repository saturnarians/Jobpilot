# JobPilot Chrome Extension (IA-2 / M3)

Manifest V3 extension. The extension owns browser interaction; JobPilot owns identity, authorization, intake, extraction, persistence and session lifecycle.

## Local development

1. Start the JobPilot API on `http://127.0.0.1:3000`.
2. Open `chrome://extensions`, enable Developer mode and choose **Load unpacked**.
3. Select this `apps/extension` directory and copy its generated extension ID.
4. Put `JOBPILOT_EXTENSION_ID=<copied-extension-id>` in `.env` (gitignored; see `.env.example`) and run `pnpm dev`, which loads it. Without it, **Continue to JobPilot** fails because the server rejects the authorization request.
5. Open a job posting (Greenhouse, Lever, Ashby, Workday or any HTTPS careers page) and click the JobPilot toolbar icon to open the side panel.
6. Click **Apply with JobPilot**. The first time, Chrome asks once for access to your JobPilot server and the supported job sites, and opens JobPilot to sign in and authorize the extension. The same click then carries on.
7. Optional: in **Settings**, switch on **Let AI draft open questions**. It also needs document generation on in JobPilot settings and `JOBPILOT_PREFILL_AI_DRAFTS=true` on the server.

## One click ([docs](../../docs/features/extension-one-click.md))

**Apply with JobPilot** is the only button. One click:

1. sends this job page to JobPilot (the click is your confirmation; the old review-and-tick step is gone) and waits until it is read. A page of a job you already sent (its `/apply` page, the next Workday step) is recognised and not sent twice;
2. on a Lever or Ashby posting with no form, opens its application page in the same tab (a navigation, never a click on the employer's site);
3. picks your candidate profile when you have exactly one, then fills empty fields with your confirmed facts and approved drafts;
4. with the AI switch on, drafts the open questions left ("Why us?", "Describe a project"), outlined in orange on the form. Sensitive questions are never sent;
5. lists what is still yours: required fields it could not answer, Workday dropdowns, embedded forms from other sites.

It chooses your saved answers in dropdowns, radio buttons and yes/no buttons. **Fill and continue** also presses Next page by page and stops at the last page; the employer's Submit is pressed only when you tap **Submit** in the panel after reviewing ([Fill and continue](../../docs/features/extension-fill-and-continue.md)).

For production, first add the reviewed HTTPS JobPilot origin to `TRUSTED_API_ORIGINS` in `popup.js` and add its exact host pattern to `optional_host_permissions` in `manifest.json`; then configure `JOBPILOT_EXTENSION_ID` to the published Chrome extension ID. This branch intentionally allows only local development origins. Do not publish until the production domain, privacy notice, permission rationale and Chrome Web Store review are complete.

## Security and behavior

- Opens a Manifest V3 side panel from the extension action. The panel reuses `popup.js` as its capture/authentication client; there is no second token or intake implementation.
- Uses `activeTab` and `scripting` only after the user opens the side panel and chooses capture.
- Requests optional host access for the exact JobPilot server origin and the named ATS hosts in `optional_host_permissions`, in **one** Chrome prompt on your first click. Nothing else: other career sites work through `activeTab` only, after you click the toolbar icon on that page. You can revoke the hosts at any time in `chrome://extensions`.
- Reads bounded visible page text and at most two bounded JSON-LD blocks. It removes common credential-like query parameters and URL fragments before persisting the source URL. It does not read cookies, passwords, browser history or unrelated tabs.
- Sends the snapshot only when you click **Apply with JobPilot** on that page; the button text says so.
- Starts the permission prompt and the Chrome Identity sign-in window synchronously in the same click (both need its user gesture); the PKCE values are prepared when the panel opens. Uses the extension redirect URI and a 60-second single-use authorization code bound to PKCE, nonce, user, tenant and extension ID.
- Stores the opaque short-lived access token only in `chrome.storage.session`; no token is written to local or synced storage.
- Uses only `instant_apply:intake:create`, `instant_apply:sessions:read`, `instant_apply:fill:read` and `instant_apply:quick_fill` (`POST /api/v1/instant-apply/sessions/:id/quick-fill`). It cannot read CVs, applications, unconfirmed facts or drafts other than the ones it writes into the form, and it never retries, cancels or submits. A token from before `quick_fill` existed counts as signed out: the next click reconnects.
- Stores one non-secret switch (AI drafts on/off) in `chrome.storage.local` through `settings.js`; `scripts/check-project.mjs` fails if that file mentions a token.
- **Filling:** after you click Apply, the extension asks JobPilot for your confirmed facts and approved drafts for this job (`POST /api/v1/instant-apply/sessions/:id/quick-fill`, the same values as `GET …/fill-data`) and fills empty, visible fields on the page and in frames from the supported ATS hosts. It never overwrites a field. **Apply** presses nothing on the employer's page; **Fill and continue** presses only a single clear Next button, and Submit only after your tap in the panel. It never fills a sign-in or create-account page (a visible password field). An equal-opportunity step (gender, ethnicity, disability, veteran status) is filled only from answers you saved in JobPilot, which the server sends only with the sensitive-answers setting on. A form embedded from a site outside the supported list gets one **Open in its own tab** link, where another Apply click works. To add an ATS, add its exact host to `optional_host_permissions` and to the manifest test; never a wildcard host. The one exception is Workday (`*.myworkdayjobs.com`, `*.myworkdaysite.com`), where every employer has its own subdomain, so Apply keeps working across the steps of its multi-step form ([Workday](../../docs/features/workday.md)).
- The API validates the snapshot again and routes it through the existing Instant Apply session/outbox service. The bounded snapshot is deleted after successful extraction or cancellation.

The side panel is a client adapter, not a separate backend or application lifecycle. It does not have access to candidate profiles, CVs, generation or employer submission.

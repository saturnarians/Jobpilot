# JobPilot Chrome Extension (IA-2 / M3)

Manifest V3 extension. The extension owns browser interaction; JobPilot owns identity, authorization, intake, extraction, persistence and session lifecycle.

## Local development

1. Start the JobPilot API on `http://127.0.0.1:3000`.
2. Open `chrome://extensions`, enable Developer mode and choose **Load unpacked**.
3. Select this `apps/extension` directory and copy its generated extension ID.
4. Put `JOBPILOT_EXTENSION_ID=<copied-extension-id>` in `.env` (gitignored; see `.env.example`) and run `pnpm dev`, which loads it. Without it, **Continue to JobPilot** fails because the server rejects the authorization request.
5. Click the JobPilot extension action to open the side panel. Keep the server origin as `http://127.0.0.1:3000`, choose **Connect account** to grant the optional host permission, then click **Continue to JobPilot** to launch the interactive sign-in/approval flow.
6. Sign in to JobPilot and explicitly authorize the requested Instant Apply permissions.
7. Open a public HTTPS job page, capture it, review the snapshot, and check the consent box before sending.

For production, first add the reviewed HTTPS JobPilot origin to `TRUSTED_API_ORIGINS` in `popup.js` and add its exact host pattern to `optional_host_permissions` in `manifest.json`; then configure `JOBPILOT_EXTENSION_ID` to the published Chrome extension ID. This branch intentionally allows only local development origins. Do not publish until the production domain, privacy notice, permission rationale and Chrome Web Store review are complete.

## Security and behavior

- Opens a Manifest V3 side panel from the extension action. The panel reuses `popup.js` as its capture/authentication client; there is no second token or intake implementation.
- Uses `activeTab` and `scripting` only after the user opens the side panel and chooses capture.
- Requests optional host access for the exact JobPilot server origin. The only job-site access it can ask for is the named ATS hosts in `optional_host_permissions`, one at a time, after you click **Allow JobPilot on <host>**.
- Reads bounded visible page text and at most two bounded JSON-LD blocks. It removes common credential-like query parameters and URL fragments before persisting the source URL. It does not read cookies, passwords, browser history or unrelated tabs.
- Requires a review and explicit confirmation before sending the snapshot.
- Requests the server host permission on the first click, then launches Chrome Identity directly from a second click so the interactive flow retains a user gesture. Uses the extension redirect URI and a 60-second single-use authorization code bound to PKCE, nonce, user, tenant and extension ID.
- Stores the opaque short-lived access token only in `chrome.storage.session`; no token is written to local or synced storage.
- Uses only `instant_apply:intake:create`, `instant_apply:sessions:read` and `instant_apply:fill:read`. It cannot read CVs, applications, unconfirmed facts or unapproved drafts, and it never retries, cancels or submits.
- **Fill this form:** after you click it, the extension reads your confirmed facts and approved drafts for the last job you sent (`GET /api/v1/instant-apply/sessions/:id/fill-data`) and fills empty, visible fields on the page you are viewing (`activeTab` + `scripting`, no host permissions for job sites). It never overwrites a field, never clicks anything and never submits; you check and submit. It never fills a sign-in or create-account page (a visible password field), and never fills an equal-opportunity step (gender, ethnicity, disability, veteran status). The browser hides forms embedded from another site. For supported ATS hosts (`boards.greenhouse.io`, `job-boards.greenhouse.io`, `jobs.lever.co`, `jobs.ashbyhq.com`, the HTTPS entries of `optional_host_permissions`), the panel offers **Allow JobPilot on <host>**: Chrome asks you once, then Fill also fills that frame. Any other embedded form gets **Open in its own tab**, where a second Fill click works. To add an ATS, add its exact host to `optional_host_permissions` and to the manifest test; never a wildcard host. The one exception is Workday (`*.myworkdayjobs.com`, `*.myworkdaysite.com`), where every employer has its own subdomain. It is offered on a Workday page so that Fill keeps working across the steps of its multi-step form ([Workday](../../docs/features/workday.md)). Tokens issued before this scope existed must reconnect.
- The API validates the snapshot again and routes it through the existing Instant Apply session/outbox service. The bounded snapshot is deleted after successful extraction or cancellation.

The side panel is a client adapter, not a separate backend or application lifecycle. It does not have access to candidate profiles, CVs, generation or employer submission.

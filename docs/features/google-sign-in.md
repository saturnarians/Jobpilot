# Google sign-in, roles and suspension

Status: implemented (PR B). Off unless the three `GOOGLE_OAUTH_*` variables are set; email and password
sign-in keeps working either way.

## What it is

"Continue with Google" on `/login`, using OpenID Connect (the identity layer on top of OAuth 2.0):
authorization-code flow with PKCE (S256), `state` and `nonce`. The library is
[openid-client](https://github.com/panva/openid-client) (MIT), a certified OpenID relying party. It handles
discovery, the code exchange and ID-token validation (signature, issuer, audience, expiry, nonce).

JobPilot keeps only Google's subject id (`sub`) and the email Google reported, in `oauth_identities`. It keeps
no Google access or refresh tokens. The code exchange happens once at sign-in, and from then on the user holds
an ordinary JobPilot session. This follows the same rule as everywhere else
(docs/architecture/data-boundaries.md): JobPilot does not hold credentials for other services.

## Flow

```
Browser            JobPilot API                                  Google
  │ GET /api/v1/auth/google/start?returnTo=/dashboard
  │──────────────▶ store {hash(state), verifier, nonce, returnTo} (10 min)
  │ ◀── 302 to Google + cookie jobpilot_google_state (Lax, HttpOnly, /api/v1/auth/google)
  │───────────────────────────────────────────────────────────────▶ consent
  │ ◀──────────────────────── 302 /api/v1/auth/google/callback?code&state
  │──────────────▶ state == cookie? row exists, unexpired? (delete it: single use)
  │                exchange code + verifier ───────────────────────▶ tokens
  │                validate ID token (sig, iss, aud, exp, nonce) ◀──
  │                match/link/create account, issue JobPilot session
  │ ◀── 200 "Signed in" page (meta refresh to returnTo) + session cookie
```

Why the callback answers with a page instead of a redirect: the session cookie is `SameSite=Strict`. A browser
does not send a Strict cookie on a navigation chain that started on another site (Google). A same-origin page
that then moves on makes the next navigation same-site, so it carries the new session.

## Account matching

1. **Known Google subject**: signs in to the linked account. Google emails can change, so the email column is
   refreshed but never used for matching once a subject is linked.
2. **Verified email that matches an existing account**: links Google to that account.
   - If that account had verified its email itself, it keeps its password.
   - If it had **not** verified its email, someone may have registered the victim's address first, hoping to
     get into the account later ("pre-account takeover"). Linking therefore clears the password, revokes
     sessions and extension tokens, and voids pending verification and reset links. The Google user then owns
     the account and can set a password through password reset.
3. **Otherwise**: a new account, email already verified, with no usable password (`password_hash = '!no-password'`).

Google must report `email_verified: true` for cases 2 and 3. Unverified emails are refused with
`/login?error=email_unverified`.

One Google account per JobPilot account. A second Google subject trying to link to an already-linked account
is refused.

## Security properties and where they are enforced

| Threat | Defence | Code |
|---|---|---|
| Authorization-code interception | PKCE S256; the verifier never leaves the server | `google-sign-in-service.ts` `start` |
| Login CSRF (attacker's callback link signs the victim in to the attacker's account) | `state` must equal the `jobpilot_google_state` cookie set in this browser | `finish` |
| Callback replay | State row deleted before the exchange (single use); 10-minute expiry | `finish` |
| ID-token replay | `nonce` checked by openid-client | `oidc-provider.ts` |
| Open redirect via `returnTo` | Allow-list of same-site task links (`/launch?…`, `/prepare?…`, `/extension/authorize?…`), otherwise `/dashboard` | `http.ts` `safeReturnTo` |
| `redirect_uri` spoofing via Host header | Rebuilt from `GOOGLE_OAUTH_REDIRECT_URI`, never from the request | `oidc-provider.ts` `exchange` |
| Session fixation | Any existing session in the browser is ended before the new one is set | `routes/google-auth.ts` |
| Provider error messages leaking | Only a short error code reaches the login page; the library message is dropped | `finish`, route |

## Roles

`users.role` is `USER` (default), `ADMIN` (reads `/admin`, opens users' accounts for support, switches agents) or `SUPERADMIN` (also adds and removes admins), read from the database on every request, so changes apply at once.

- `requireRole(ctx, role)` and `requireAdmin(ctx)` live in `apps/api/src/routes/guards.ts`.
- Extension tokens never carry a role; they keep their narrow scopes.
- Admin routes accept an `ADMIN` web session, or the static `x-admin-token` header (`JOBPILOT_ADMIN_TOKEN`) for
  scripts and monitoring.
- `GET /api/v1/admin/audit-log?limit=50` returns the newest audit entries.

## Suspension

`UserAdminService.suspend(actor, userId, reason)` sets `users.suspended_at`, deletes sessions and revokes
extension tokens. While suspended, password sign-in, Google sign-in, session lookup, session renewal and
extension tokens all refuse. Password sign-in reports suspension only after the password is proven, so
suspension status cannot be used to probe which emails exist. Unsuspending does not revive old sessions.

The last active superadmin, or the last admin when there is no superadmin, cannot be demoted or suspended (`LAST_ADMIN`). The first one is made, and a lost one
recovered, with the operator CLI: `pnpm admin users role <email> SUPERADMIN` (docs/operations/admin-cli.md).

## Audit log

`admin_audit_log` is append-only. Each role change, suspension and unsuspension writes its row in the same
transaction as the change. `target_user_id` deliberately has no foreign key, so the trail survives account
deletion. It holds an opaque id and the reason, no profile data.

## Deleting a Google-only account

There is no password to re-check. Deletion therefore needs a sign-in from the last 15 minutes plus the account
email typed in the confirmation field. Session renewal copies the original sign-in time forward
(`sessions.authenticated_at`), so a stolen, renewed session does not count as a fresh sign-in.

## Setup (Google Cloud console)

1. APIs & Services → OAuth consent screen: External, app name, support email. The scopes are `openid`,
   `email` and `profile`, all non-sensitive, so Google does not require app verification.
2. Credentials → Create OAuth client ID → Web application. Authorised redirect URI:
   `https://<your host>/api/v1/auth/google/callback` (for local development, `http://localhost:3000/...`).
3. Set the three variables (see `.env.example`). Set all three or none; startup fails on a partial set, on a
   wrong callback path, or on a non-https URI in production.

Cost: free. Google does not charge for Sign in with Google.

## Trade-offs

- **openid-client rather than Auth.js / Better Auth.** JobPilot already had its own session, verification
  and reset system, plus extension PKCE. A full auth framework would replace all of it. openid-client adds
  only the protocol part, and that part is the one where hand-written code tends to get things wrong.
- **State in the database plus a cookie, not a signed cookie alone.** Server-side state makes it single use and
  keeps the PKCE verifier off the client. It costs one row per attempt, swept on startup.
- **Postgres.** Migration 018 is SQLite-only, like 013–017, because the API runs on SQLite (ADR-0002). The
  Postgres baseline must gain these columns when that move happens.

## Not verified

The flow was tested end to end against a local fake issuer (real openid-client, RS256 ID tokens, PKCE and
`redirect_uri` checks), not against live Google. Before launch, sign in once with a real Google OAuth client.

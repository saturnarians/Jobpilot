# Support access

An admin can work inside one user's account to help them. Roles form a ladder: **superadmin → admin → user (and the [agents](../features/agents.md) that act for that user)**. Each level can open accounts below it, never at its own level or above.

| | Opens | Sensitive answers (salary, visa, gender…) |
|---|---|---|
| Admin | Users | Sees that an answer exists, not what it says; can't change it |
| Superadmin | Users and admins | Can read and change them; each read is in the audit log |

## Using it

`/admin/accounts` → *Open an account*: the account's email, a reason, and your own password. The **tab** you used now works as that user, under a banner that stays in view. Other tabs are still your own account. It ends when you press *Leave this account*, after 30 minutes, when you sign out, or when either person's role changes.

## What stays with the owner

Reading and writing is allowed, except: giving consent (automation, AI drafting, autonomous mode), submitting an application, payments, the full data export, deleting the account, and connecting the extension, Telegram or AI assistants, and managing the user's own AI key. Screenshots of filled forms are hidden because they can show sensitive answers. For an export or deletion request, use `pnpm admin` on the server.

## The record

- Opening an account (`support.open`, with the reason), every change (`support.change`, method and path, never content) and each superadmin read of sensitive answers are in the audit log. A change is logged before it runs.
- The user sees every visit and its reason under `/account/data` → *Support access*.

## How it works

The tab keeps the access id in `sessionStorage` and sends it as `x-jobpilot-support`. The server acts as the user only for requests carrying a live id that belongs to the caller's session (`SupportAccessService.resolve`, re-checked on every request). A request with an ended id is refused, so nothing meant for the user can be written to the admin's own account. The refused list is in `apps/api/src/http/support-mode.ts`: **add any new route that gives consent, spends money or reveals sensitive answers.**

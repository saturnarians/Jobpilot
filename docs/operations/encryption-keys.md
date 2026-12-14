# Data encryption key: backup, rotation and loss

**Applies to:** `JOBPILOT_DATA_ENCRYPTION_KEY`, which encrypts sensitive application answers (EEO, salary, visa sponsorship, work authorization, notice period, relocation) in `application_answers`. JobPilot stores no external logins or session cookies, so this key protects those answers and users' own AI keys (`own_ai_keys`, [own-ai-key.md](../features/own-ai-key.md)).
**Code:** `packages/security/src/secret-box.ts` (AES-256-GCM, per-value IV, AAD bound to user, tenant and category; ciphertext format `enc:v1:<key id>:<data>`), `scripts/rotate-data-key.ts`.
**Must be done before launch:** steps 1 and 2 below, plus one practice rotation (step 3) on a staging copy, recorded in `memory.md`.

## 1. Create the key

```bash
pnpm data-key:generate        # prints 32 random bytes, base64
```

Never commit it, put it in `.env.example`, paste it into chat or tickets, or log it. The app logs only the 8-character key id (`SecretBox.currentKeyId`), never the key.

## 2. Store and back it up

- **Runtime:** inject `JOBPILOT_DATA_ENCRYPTION_KEY` from a secret manager or the host's protected environment. Low-cost options: Infisical (open source, self-hostable), Doppler free tier, or your cloud's secret manager. On a single Fedora host, a root-owned `0600` env file loaded by systemd (`EnvironmentFile=`) or `systemd-creds` works.
- **Backup:** keep **two** copies outside the server, for example a password manager entry plus a sealed offline copy. Record the key id next to each copy.
- **Never back the key up with the database.** A database backup plus its key in the same place is the same as no encryption. The SQLite backup procedure (`docs/operations/production-runbook.md`) must not include the env file.
- **Access:** only the people who deploy production. Review who has access when someone leaves.

## 3. Rotate

Rotate yearly, when someone with key access leaves, or right away if the key may have leaked.

1. Generate the new key: `pnpm data-key:generate`. Back it up (step 2) **before** using it.
2. Deploy with both keys:
   `JOBPILOT_DATA_ENCRYPTION_KEY=<new>` and `JOBPILOT_DATA_ENCRYPTION_KEY_PREVIOUS=<old>`.
   New values use the new key; existing values still decrypt with the old one, so users see no interruption.
3. Re-encrypt existing values:
   ```bash
   JOBPILOT_DATA_ENCRYPTION_KEY=<new> JOBPILOT_DATA_ENCRYPTION_KEY_PREVIOUS=<old> pnpm data-key:rotate --dry-run
   JOBPILOT_DATA_ENCRYPTION_KEY=<new> JOBPILOT_DATA_ENCRYPTION_KEY_PREVIOUS=<old> pnpm data-key:rotate
   ```
   The script prints `total`, `rotated`, `alreadyCurrent`, `unreadable`, and `checked`, `rotated`, `unreadable` for users' AI keys under `ownAiKeys`. It exits with status 1 if anything is `unreadable`; it never changes or deletes a value it cannot decrypt. It is safe to re-run.
4. Run it once more and confirm `rotated: 0` and `unreadable: 0`.
5. Remove `JOBPILOT_DATA_ENCRYPTION_KEY_PREVIOUS` and redeploy.
6. Keep the old key's backup until the next database backup that contains only new-key values has aged past your backup retention, then destroy it. Older database backups still need the old key to restore their sensitive answers.
7. Record the date, both key ids and the script output in `memory.md`.

**Suspected leak:** rotate immediately (steps 1–5), then treat it as an incident: assume the leaked key plus any database copy an attacker holds exposes those answers, and follow the user-notification process.

## 4. If the key is lost

Encrypted answers cannot be recovered. That is by design.

- The app keeps working: unreadable answers are skipped (`ApplicationAnswersService.list`), and sensitive defaults simply aren't filled.
- Generate and deploy a new key, ask affected users to re-enter their sensitive defaults, then delete the unreadable rows (`SELECT id FROM application_answers WHERE category IS NOT NULL` and check each with the rotation script's `unreadable` count).
- Nothing else is affected: CVs, facts, applications and accounts are not encrypted with this key.

## 5. Checks

- `tests/autopilot-security.test.ts`: round trip, AAD binding, tamper detection, previous-key decryption, rotation re-encrypts everything, re-runs are no-ops, a missing key reports `unreadable` without losing data.
- Sensitive defaults stay off, and cannot be saved, without a valid key (`autopilotFlagsFromEnv`, `ApplicationAnswersService.save`).

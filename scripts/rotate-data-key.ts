#!/usr/bin/env -S node --experimental-strip-types
/**
 * Re-encrypts sensitive application answers and users' own AI keys with the current data key. See docs/operations/encryption-keys.md.
 *
 *   JOBPILOT_DATA_ENCRYPTION_KEY=<new> JOBPILOT_DATA_ENCRYPTION_KEY_PREVIOUS=<old> pnpm data-key:rotate [--dry-run]
 *
 * Exits 1 if any value could not be decrypted with the loaded keys, so a rotation never "finishes" with data
 * left behind. Safe to re-run.
 */
import { SqliteStore } from '../packages/persistence/src/sqlite-store.ts';
import { SecretBox } from '../packages/security/src/secret-box.ts';
import { rotateAnswerEncryption } from '../packages/application-answers/src/answers-service.ts';
import { OwnAiKeyService, ownAiOptionsFromEnv } from '../packages/own-ai/src/own-ai-service.ts';

const box = SecretBox.fromEnv();
if (!box) { console.error('Set JOBPILOT_DATA_ENCRYPTION_KEY (the new key, 32 bytes base64) and JOBPILOT_DATA_ENCRYPTION_KEY_PREVIOUS (the old key).'); process.exit(2); }
const dryRun = process.argv.includes('--dry-run');
const store = new SqliteStore();
try {
  const report = await rotateAnswerEncryption(store, box, { dryRun });
  // Own AI keys are rotated whether or not the feature is on now: keys saved while it was on are still encrypted.
  const ownAiKeys = await new OwnAiKeyService(store, { ...ownAiOptionsFromEnv(), box }).rotateEncryption({ dryRun });
  console.log(JSON.stringify({ currentKeyId: box.currentKeyId, dryRun, ...report, ownAiKeys }, null, 2));
  if (ownAiKeys.unreadable) { console.error(`${ownAiKeys.unreadable} own AI key(s) could not be decrypted with the loaded keys. Do not remove the previous key yet.`); process.exitCode = 1; }
  if (report.unreadable) { console.error(`${report.unreadable} value(s) could not be decrypted with the loaded keys. Do not remove the previous key yet.`); process.exitCode = 1; }
} finally { store.close(); }

import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const source = resolve(process.argv[2] ?? (process.env.JOBPILOT_DB_PATH || './.data/jobpilot.sqlite'));
const backup = resolve(process.argv[3] ?? `${source}.backup-${Date.now()}.sqlite`);
const scratch = mkdtempSync(join(tmpdir(), 'jobpilot-restore-check-'));
const restored = join(scratch, 'restored.sqlite');
let originalDb;
let backupDb;
let restoredDb;
try {
  originalDb = new DatabaseSync(source);
  const quickCheck = originalDb.prepare('PRAGMA quick_check').get();
  if (!quickCheck || Object.values(quickCheck)[0] !== 'ok') throw new Error('Source database integrity check failed.');
  originalDb.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
  backupDb = new DatabaseSync(backup, { readOnly: true });
  const backupCheck = backupDb.prepare('PRAGMA quick_check').get();
  if (!backupCheck || Object.values(backupCheck)[0] !== 'ok') throw new Error('Backup integrity check failed.');
  backupDb.close(); backupDb = undefined;
  copyFileSync(backup, restored);
  restoredDb = new DatabaseSync(restored, { readOnly: true });
  const restoredCheck = restoredDb.prepare('PRAGMA quick_check').get();
  if (!restoredCheck || Object.values(restoredCheck)[0] !== 'ok') throw new Error('Restored copy integrity check failed.');
  const tables = restoredDb.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type='table'").get().count;
  console.log(JSON.stringify({ status: 'PASS', source, backup, restoredCopyIntegrity: 'ok', tableCount: tables, note: 'Local SQLite drill only; not evidence of remote backup durability or production restore objectives.' }, null, 2));
  // Monitoring (docs/operations/monitoring.md): record the successful backup so a missing one raises an alert.
  try {
    const now = new Date().toISOString();
    originalDb.prepare(`INSERT INTO service_heartbeats (service, instance, started_at, last_seen_at, details_json) VALUES ('backup', 'backup-script', ?, ?, ?)
      ON CONFLICT (service) DO UPDATE SET last_seen_at = excluded.last_seen_at, started_at = excluded.started_at, details_json = excluded.details_json`)
      .run(now, now, JSON.stringify({ tableCount: tables }));
  } catch { /* older database without the table: the backup itself still succeeded */ }
  const pingUrl = process.env.JOBPILOT_HEARTBEAT_URL_BACKUP?.trim();
  if (pingUrl?.startsWith('https://') || /^http:\/\/(localhost|127\.|uptime-kuma)/.test(pingUrl ?? '')) {
    await fetch(pingUrl, { signal: AbortSignal.timeout(5_000) }).catch(() => undefined);
  }
} catch (error) {
  console.error(`Backup/restore check failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  try { originalDb?.close(); } catch {}
  try { backupDb?.close(); } catch {}
  try { restoredDb?.close(); } catch {}
  rmSync(scratch, { recursive: true, force: true });
}

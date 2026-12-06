/**
 * JobPilot operator CLI (docs/operations/admin-cli.md). Runs on the machine that holds the database, with the
 * same environment as the API, and talks to the database directly. That is why it can recover a server with
 * no web admins left.
 *
 *   pnpm admin users list [--search ada] [--limit 50] [--json]
 *   pnpm admin users show <email|id> [--json]
 *   pnpm admin users role <email|id> USER|ADMIN
 *   pnpm admin users suspend <email|id> --reason "..."
 *   pnpm admin users unsuspend <email|id>
 *   pnpm admin users set-plan <email|id> FREE|PRO --reason "..."
 *   pnpm admin users export <email|id> --out ./ada.json
 *   pnpm admin users delete <email|id> --confirm <the user's email>
 *   pnpm admin sources health [--json]
 *   pnpm admin audit [--limit 50] [--json]
 *
 * Every change is written to admin_audit_log with actor `cli:<os user>`.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { SqliteStore } from '../../../packages/persistence/src/sqlite-store.ts';
import { ApiPersistence } from '../../../packages/persistence/src/api-persistence.ts';
import { UserAdminError, UserAdminService, type UserSummary } from '../../../packages/identity/src/user-admin-service.ts';
import { BillingError } from '../../../packages/billing/src/billing-service.ts';
import { createPrefillRuntime } from '../../../packages/composition/src/prefill-runtime.ts';
import { createAccountRuntime } from '../../../packages/composition/src/account-runtime.ts';
import { CvStorageService } from '../../../packages/storage/src/cv-storage.ts';

const USAGE = `Usage: pnpm admin <command>
  users list [--search TEXT] [--limit N] [--json]
  users show <email|id> [--json]
  users role <email|id> USER|ADMIN
  users suspend <email|id> --reason TEXT
  users unsuspend <email|id>
  users set-plan <email|id> FREE|PRO --reason TEXT
  users export <email|id> --out FILE
  users delete <email|id> --confirm EMAIL
  sources health [--json]
  audit [--limit N] [--json]`;

class UsageError extends Error {}

export async function run(argv: string[], out: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: {
      json: { type: 'boolean', default: false }, search: { type: 'string' }, limit: { type: 'string' },
      reason: { type: 'string' }, out: { type: 'string' }, confirm: { type: 'string' }, help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help || positionals.length === 0) { out(USAGE); return positionals.length === 0 && !values.help ? 2 : 0; }

  const actor = `cli:${safeUsername()}`;
  const store = new SqliteStore();
  try {
    const admin = new UserAdminService(store);
    const [area, command, reference, argument] = positionals;
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    if (limit !== undefined && !Number.isSafeInteger(limit)) throw new UsageError('--limit must be a whole number.');
    const print = (data: unknown, text: () => string) => out(values.json ? JSON.stringify(data, null, 2) : text());

    if (area === 'users' && command === 'list') {
      const users = await admin.listUsers({ search: values.search, limit });
      print(users, () => users.length ? table(users.map(row)) : 'No users.');
      return 0;
    }
    if (area === 'users' && command && reference) {
      const user = await admin.findUser(reference);
      switch (command) {
        case 'show': print(user, () => table([row(user)])); return 0;
        case 'role':
          await admin.setRole(actor, user.id, argument?.toUpperCase());
          out(`${user.email} is now ${argument?.toUpperCase()}.`); return 0;
        case 'suspend':
          await admin.suspend(actor, user.id, requireOption(values.reason, '--reason'));
          out(`${user.email} suspended; sessions and extension tokens revoked.`); return 0;
        case 'unsuspend':
          await admin.unsuspend(actor, user.id);
          out(`${user.email} can sign in again.`); return 0;
        case 'set-plan': {
          const plan = argument?.toUpperCase();
          if (plan !== 'FREE' && plan !== 'PRO') throw new UsageError('Plan must be FREE or PRO.');
          const reason = requireOption(values.reason, '--reason');
          await accountRuntime(store).billing.setPlanByAdmin(user.id, user.tenantId, plan);
          await admin.record(actor, 'user.plan.set', user.id, { plan, reason });
          out(`${user.email} is now on ${plan}.`); return 0;
        }
        case 'export': {
          const file = requireOption(values.out, '--out');
          if (existsSync(file)) throw new UsageError(`${file} already exists; choose a new file.`);
          const data = await accountRuntime(store).accountData.export(user.id, user.tenantId);
          // Owner-only permissions: the export holds the user's CV and decrypted answers.
          writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600, flag: 'wx' });
          await admin.record(actor, 'user.export', user.id, {});
          out(`Exported ${user.email} to ${file} (mode 600). Delete it once it has been handed over.`); return 0;
        }
        case 'delete': {
          if (values.confirm?.trim().toLowerCase() !== user.email) throw new UsageError(`Repeat the user's email with --confirm to delete ${user.email}.`);
          if (user.role === 'ADMIN') throw new UsageError('Demote this admin to USER before deleting the account.');
          await accountRuntime(store).accountData.delete(user.id, user.tenantId);
          await admin.record(actor, 'user.delete', user.id, {});
          out(`Deleted ${user.email} and all their data.`); return 0;
        }
      }
    }
    if (area === 'sources' && command === 'health') {
      const sources = await new ApiPersistence(store).listJobSources();
      print(sources, () => sources.length ? table(sources.map((source) => ({ name: String(source.name), enabled: String(Boolean(source.enabled)),
        status: String(source.status ?? '-'), lastFetchedAt: String(source.lastFetchedAt ?? '-'), lastError: String(source.lastError ?? '') }))) : 'No job sources configured.');
      return 0;
    }
    if (area === 'audit') {
      const entries = await admin.auditLog(limit ?? 50);
      print(entries, () => entries.length ? table(entries.map((entry) => ({ at: entry.createdAt, actor: entry.actor, action: entry.action,
        target: entry.targetUserId ?? '-', details: JSON.stringify(entry.details) }))) : 'Audit log is empty.');
      return 0;
    }
    throw new UsageError(`Unknown command: ${positionals.join(' ')}\n${USAGE}`);
  } finally {
    store.close();
  }
}

function accountRuntime(store: SqliteStore) {
  return createAccountRuntime(store, { applicationAnswers: createPrefillRuntime(store).applicationAnswers, cvStorage: new CvStorageService(store) });
}

function row(user: UserSummary): Record<string, string> {
  return {
    email: user.email, id: user.id, role: user.role,
    status: user.suspendedAt ? 'SUSPENDED' : user.emailVerifiedAt ? 'ACTIVE' : 'UNVERIFIED',
    signIn: [user.hasPassword ? 'password' : '', user.googleLinked ? 'google' : ''].filter(Boolean).join('+') || '-',
    created: user.createdAt.slice(0, 10),
  };
}

function table(rows: Record<string, string>[]): string {
  const keys = Object.keys(rows[0]!);
  const width = keys.map((key) => Math.max(key.length, ...rows.map((item) => (item[key] ?? '').length)));
  const line = (cells: string[]) => cells.map((cell, index) => cell.padEnd(width[index]!)).join('  ').trimEnd();
  return [line(keys), line(width.map((size) => '-'.repeat(size))), ...rows.map((item) => line(keys.map((key) => item[key] ?? '')))].join('\n');
}

function requireOption(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new UsageError(`${name} is required.`);
  return value.trim();
}

function safeUsername(): string {
  try { return userInfo().username || 'unknown'; } catch { return process.env.USER ?? 'unknown'; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    const known = error instanceof UsageError || error instanceof UserAdminError || error instanceof BillingError
      || (error instanceof TypeError && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS'));
    process.stderr.write(`${known ? (error as Error).message : 'Unexpected error; nothing further was changed.'}\n`);
    if (!known) console.error(error);
    process.exitCode = 1;
  });
}

/**
 * JobPilot operator CLI (docs/operations/admin-cli.md). Runs on the machine that holds the database, with the
 * same environment as the API, and talks to the database directly. That is why it can recover a server with
 * no web admins left.
 *
 *   pnpm admin users list [--search ada] [--limit 50] [--json]
 *   pnpm admin users show <email|id> [--json]
 *   pnpm admin users role <email|id> USER|ADMIN|SUPERADMIN
 *   pnpm admin admins list [--json]
 *   pnpm admin users suspend <email|id> --reason "..."
 *   pnpm admin users unsuspend <email|id>
 *   pnpm admin users verify <email|id> --reason "..."   mark the email verified (support; audit-logged)
 *   pnpm admin users set-plan <email|id> FREE|PRO --reason "..."
 *   pnpm admin users export <email|id> --out ./ada.json
 *   pnpm admin users delete <email|id> --confirm <the user's email>
 *   pnpm admin applications list <email|id> [--json]
 *   pnpm admin applications mark <email|id> <job-url|application-id> applied|failed [--title T --company C]
 *   pnpm admin recommendations run <email|id> [--min-score N] [--json]
 *   pnpm admin recommendations list <email|id> [--min-score N] [--limit N] [--json]
 *   pnpm admin pipeline run <email|id> [--json]
 *   pnpm admin accuracy [--days 30] [--json]
 *   pnpm admin sources health [--json]
 *   pnpm admin sources suggestions [--status NEEDS_REVIEW] [--limit N] [--json]   boards behind pasted job links
 *   pnpm admin sources approve|reject <key> [--reason "..."]
 *   pnpm admin audit [--limit 50] [--json]
 *   pnpm admin status [--json]                  every module, queue and heartbeat (exit 1 when anything is DOWN)
 *   pnpm admin retention [--weeks 8] [--json]   active users and signup cohorts
 *   pnpm admin matches [--days 7] [--json]      matches per user: median, spread, users with none
 *
 * Every change is written to admin_audit_log with actor `cli:<os user>`.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { openDatabase } from '../../../packages/persistence/src/open-database.ts';
import { SourceSuggestions, SuggestionError, SUGGESTION_STATUSES, type SuggestionStatus } from '../../../packages/persistence/src/source-suggestions.ts';
import { ApiPersistence } from '../../../packages/persistence/src/api-persistence.ts';
import { UserAdminError, UserAdminService, type UserSummary } from '../../../packages/identity/src/user-admin-service.ts';
import { BillingError } from '../../../packages/billing/src/billing-service.ts';
import { createPrefillRuntime } from '../../../packages/composition/src/prefill-runtime.ts';
import { createAccountRuntime } from '../../../packages/composition/src/account-runtime.ts';
import { ApplicationService } from '../../../packages/applications/src/application-service.ts';
import { createPipelineService, createScoringService } from '../../../packages/composition/src/scoring-runtime.ts';
import { InstantApplyService } from '../../../packages/instant-apply/src/instant-apply-service.ts';
import { FillAccuracyService } from '../../../packages/browser-prefill/src/fill-accuracy.ts';
import { CvStorageService } from '../../../packages/storage/src/cv-storage.ts';
import { readThresholds, SystemStatus } from '../../../packages/observability/src/status.ts';
import { RetentionService } from '../../../packages/observability/src/retention.ts';
import { MatchStatsService } from '../../../packages/observability/src/matches.ts';
import { MatchCoach } from '../../../packages/scoring/src/match-coach.ts';
import { generatorFromEnv } from '../../../packages/generation/src/text-generation.ts';
import { emailSenderFromEnv } from '../../../packages/email/src/email-sender.ts';
import { searchFromEnv } from '../../../packages/outreach/src/search.ts';
import { scannerFromEnv } from '../../../packages/storage/src/virus-scanner.ts';

const USAGE = `Usage: pnpm admin <command>
  users list [--search TEXT] [--limit N] [--json]
  users show <email|id> [--json]
  users role <email|id> USER|ADMIN|SUPERADMIN
  admins list [--json]
  users suspend <email|id> --reason TEXT
  users unsuspend <email|id>
  users verify <email|id> --reason TEXT
  users set-plan <email|id> FREE|PRO --reason TEXT
  users export <email|id> --out FILE
  users delete <email|id> --confirm EMAIL
  applications list <email|id> [--json]
  applications mark <email|id> <job-url|application-id> applied|failed [--title TEXT --company TEXT]
  recommendations run <email|id> [--min-score N] [--json]
  recommendations list <email|id> [--min-score N] [--limit N] [--json]
  pipeline run <email|id> [--json]
  accuracy [--days N] [--json]
  sources health [--json]
  sources suggestions [--status STATUS] [--limit N] [--json]
  sources approve <key> [--reason TEXT]
  sources reject <key> [--reason TEXT]
  audit [--limit N] [--json]
  status [--json]
  retention [--weeks N] [--json]
  matches [--days N] [--json]`;

class UsageError extends Error {}

export async function run(argv: string[], out: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: {
      json: { type: 'boolean', default: false }, search: { type: 'string' }, limit: { type: 'string' },
      reason: { type: 'string' }, out: { type: 'string' }, confirm: { type: 'string' }, help: { type: 'boolean', short: 'h', default: false },
      title: { type: 'string' }, company: { type: 'string' }, status: { type: 'string' }, 'min-score': { type: 'string' }, days: { type: 'string' }, weeks: { type: 'string' },
    },
  });
  if (values.help || positionals.length === 0) { out(USAGE); return positionals.length === 0 && !values.help ? 2 : 0; }

  const actor = `cli:${safeUsername()}`;
  const store = await openDatabase();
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
    if (area === 'admins' && command === 'list') {
      const admins = await admin.listAdmins();
      print(admins, () => admins.length ? table(admins.map(row)) : 'No admins.');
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
        case 'verify':
          await admin.verifyEmail(actor, user.id, requireOption(values.reason, '--reason'));
          out(`${user.email} is verified.`); return 0;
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
          if (user.role !== 'USER') throw new UsageError('Demote this admin to USER before deleting the account.');
          await accountRuntime(store).accountData.delete(user.id, user.tenantId);
          await admin.record(actor, 'user.delete', user.id, {});
          out(`Deleted ${user.email} and all their data.`); return 0;
        }
      }
    }
    if (area === 'applications' && command === 'list' && reference) {
      const user = await admin.findUser(reference);
      const applications = await new ApplicationService(store).listForUser(user.id, user.tenantId);
      print(applications, () => applications.length ? table(applications.map((item) => ({ id: item.id, job: item.jobTitle, company: item.companyName,
        status: item.status, updated: item.updatedAt.slice(0, 16).replace('T', ' ') }))) : `${user.email} has no applications.`);
      return 0;
    }
    if (area === 'applications' && command === 'mark' && reference && argument) {
      const outcomeWord = positionals[4]?.toLowerCase();
      if (outcomeWord !== 'applied' && outcomeWord !== 'failed') throw new UsageError('Say whether it was applied or failed: … mark <user> <job-url|application-id> applied|failed');
      const outcome = outcomeWord === 'applied' ? 'SUBMITTED' as const : 'FAILED' as const;
      const user = await admin.findUser(reference);
      const service = new ApplicationService(store);
      let result;
      let jobId: string | null = null;
      if (/^https?:\/\//i.test(argument)) {
        // A job URL: find the collected job (apply or source link), or use --title/--company for one found elsewhere.
        const trimmed = argument.replace(/\/+$/, '');
        const job = await store.queryOne<{ id: string; title: string; company: string }>(
          `SELECT id, title, company FROM jobs WHERE rtrim(apply_url, '/') = $1 OR rtrim(source_url, '/') = $1 ORDER BY dedupe_rank ASC, last_seen_at DESC LIMIT 1`, [trimmed]);
        const jobTitle = values.title ?? job?.title;
        const companyName = values.company ?? job?.company;
        if (!jobTitle || !companyName) throw new UsageError('No collected job has that URL. Add --title and --company to record it anyway.');
        jobId = job?.id ?? null;
        result = await service.recordOutcome(user.id, user.tenantId, { jobTitle, companyName }, outcome);
      } else {
        result = await service.recordOutcome(user.id, user.tenantId, { applicationId: argument }, outcome);
      }
      if (jobId && outcome === 'SUBMITTED') {
        await store.execute(`INSERT INTO saved_jobs (user_id, tenant_id, job_id, status, saved_at, updated_at) VALUES ($1, $2, $3, 'APPLIED', $4, $4)
          ON CONFLICT (user_id, tenant_id, job_id) DO UPDATE SET status = 'APPLIED', updated_at = excluded.updated_at`, [user.id, user.tenantId, jobId, new Date().toISOString()]);
      }
      await admin.record(actor, 'application.mark', user.id, { applicationId: result.application.id, outcome, created: result.created, ...(jobId ? { jobId } : {}) });
      out(`${result.created ? 'Recorded' : 'Updated'} "${result.application.jobTitle}" at ${result.application.companyName} as ${outcomeWord} for ${user.email}.`);
      return 0;
    }
    if (area === 'recommendations' && (command === 'run' || command === 'list') && reference) {
      const minScore = values['min-score'] === undefined ? undefined : Number(values['min-score']);
      if (minScore !== undefined && (!Number.isInteger(minScore) || minScore < 1 || minScore > 10)) throw new UsageError('--min-score must be a whole number from 1 to 10.');
      const user = await admin.findUser(reference);
      const scoring = createScoringService(store, createPrefillRuntime(store).resumes);
      if (command === 'run') {
        const result = await scoring.runPass(user.id, user.tenantId, { minScore });
        print(result, () => result.searches === 0 ? `${user.email} has no active saved searches.`
          : `Scored ${result.candidates} jobs for ${user.email}: ${result.aiScored} by AI, ${result.rulesScored} by rules, ${result.reused} unchanged. Queued ${result.queued}.`
            + (result.aiStoppedBecause ? ` AI stopped: ${result.aiStoppedBecause}.` : ''));
        await admin.record(actor, 'recommendations.run', user.id, { queued: result.queued, aiScored: result.aiScored });
        return 0;
      }
      const { rows } = await scoring.recommendations(user.id, user.tenantId, { minScore, limit: limit ?? 20 });
      print(rows, () => rows.length ? table(rows.map((item) => ({ score: `${item.score}${item.method === 'AI' ? '' : '~'}`, job: String(item.title), company: String(item.company),
        queue: String(item.queueStatus ?? '-') }))) : `No recommendations for ${user.email} at that score.`);
      return 0;
    }
    // Moves the user's opted-in queue forward now (prepare, then request fills), within the same daily caps as the worker.
    // Extraction and form fills then run in `pnpm worker`.
    if (area === 'pipeline' && command === 'run' && reference) {
      const user = await admin.findUser(reference);
      const runtime = createPrefillRuntime(store);
      const scoring = createScoringService(store, runtime.resumes);
      const { billing } = createAccountRuntime(store, { applicationAnswers: runtime.applicationAnswers, cvStorage: new CvStorageService(store) });
      const pipeline = createPipelineService(store, { scoring, instantApply: new InstantApplyService(store), prefill: runtime.service, candidateProfiles: runtime.candidateProfiles, billing });
      const result = await pipeline.advance(user.id, user.tenantId);
      print(result, () => `Prepared ${result.prepared} and started ${result.fillsRequested} form fills for ${user.email}; skipped ${result.skipped}.`
        + (result.stoppedBecause ? ` Stopped: ${result.stoppedBecause}.` : '') + (result.prepared ? ' Run `pnpm worker` to read the pages.' : ''));
      await admin.record(actor, 'pipeline.run', user.id, { prepared: result.prepared, fills: result.fillsRequested });
      return 0;
    }
    // Form-fill accuracy across all users: by portal and site, no user ids or values (docs/features/fill-accuracy.md).
    if (area === 'accuracy') {
      const days = values.days === undefined ? 30 : Number(values.days);
      if (!Number.isInteger(days) || days < 1 || days > 365) throw new UsageError('--days must be a whole number from 1 to 365.');
      const report = await new FillAccuracyService(store).forOperators(days);
      const pct = (value: number | null) => value === null ? '-' : `${Math.round(value * 100)}%`;
      const rows = (groups: typeof report.byPortal) => groups.map((group) => ({ name: group.name, forms: String(group.runs), reviewed: String(group.reviewedRuns),
        filled: pct(group.coverage), correct: pct(group.accuracy), ai_correct: pct(group.aiAccuracy), not_stuck: String(group.didNotStick),
        left_for_user: String(group.leftForYou), blocked: String(group.blocked), failed: String(group.failed) }));
      print(report, () => report.total.runs === 0 ? `No form fills in the last ${days} days.`
        : `Last ${days} days: ${report.total.runs} form fills by ${report.users} users; filled ${pct(report.total.coverage)} of answerable fields; `
          + `${pct(report.total.accuracy)} correct over ${report.total.reviewedRuns} reviewed.\n\nBy portal\n${table(rows(report.byPortal))}\n\nBy site\n${table(rows(report.bySite))}`);
      return 0;
    }
    if (area === 'sources' && command === 'health') {
      const sources = await new ApiPersistence(store).listJobSources();
      print(sources, () => sources.length ? table(sources.map((source) => ({ name: String(source.name), enabled: String(Boolean(source.enabled)),
        status: String(source.status ?? '-'), lastFetchedAt: String(source.lastFetchedAt ?? '-'), lastError: String(source.lastError ?? '') }))) : 'No job sources configured.');
      return 0;
    }
    if (area === 'sources' && command === 'suggestions') {
      const status = values.status?.toUpperCase();
      if (status !== undefined && !(SUGGESTION_STATUSES as readonly string[]).includes(status)) throw new UsageError(`--status must be one of ${SUGGESTION_STATUSES.join(', ')}.`);
      const suggestions = new SourceSuggestions(store);
      const items = await suggestions.list({ status: status as SuggestionStatus | undefined, limit });
      const counts = await suggestions.counts();
      print({ counts, suggestions: items }, () => {
        const summary = Object.entries(counts).map(([name, total]) => `${name} ${total}`).join(', ') || 'none yet';
        return `Suggested sources: ${summary}\n\n` + (items.length ? table(items.map((item) => ({ key: item.key, status: item.status,
          pasted: String(item.timesSuggested), jobs: item.jobsFound === null ? '-' : String(item.jobsFound), lastPasted: item.lastSuggestedAt.slice(0, 10),
          note: item.note ?? '' }))) : 'No suggestions match.');
      });
      return 0;
    }
    if (area === 'sources' && (command === 'approve' || command === 'reject') && reference) {
      const suggestions = new SourceSuggestions(store);
      const item = command === 'approve' ? await suggestions.approve(reference, actor, values.reason) : await suggestions.reject(reference, actor, values.reason);
      await new UserAdminService(store).record(actor, `source.suggestion.${command}`, null, { key: item.key, reason: values.reason ?? null });
      out(command === 'approve' ? `${item.key} approved. The collector checks it on its next pass and adds it if it has jobs.`
        : `${item.key} rejected.${item.sourceId ? ' It is no longer collected, and its jobs have left the listing.' : ''}`);
      return 0;
    }
    if (area === 'status') {
      const generator = generatorFromEnv();
      const report = await new SystemStatus(store, () => ({
        ai: generator ? { configured: true, used: null, limit: generator.budget.limit } : null,
        email: Boolean(emailSenderFromEnv(process.env, false)),
        search: Boolean(searchFromEnv()),
        scanner: scannerFromEnv(),
      }), readThresholds()).report();
      print(report, () => `Overall: ${report.level}\n\n${table(report.components.map((component) => ({ module: component.name, level: component.level, detail: component.detail })))}`);
      return report.level === 'DOWN' ? 1 : 0;
    }
    if (area === 'matches') {
      const days = values.days === undefined ? 7 : Number(values.days);
      if (!Number.isInteger(days) || days < 1 || days > 90) throw new UsageError('--days must be a whole number from 1 to 90.');
      const report = await new MatchStatsService(store).report(days);
      const coach = await new MatchCoach(store, createScoringService(store, createPrefillRuntime(store).resumes, null), new ApiPersistence(store)).stats(days);
      const pct = (value: number | null) => (value === null ? '-' : `${Math.round(value * 100)}%`);
      print({ ...report, coach }, () => [
        `Last ${days} days · ${report.users} users: ${report.searching} searching, ${report.notSearching} with no active saved search (they cannot get matches)`,
        report.searching ? `Matches per searching user: median ${report.median}, average ${report.average}, 90% get ${report.p90} or fewer · total ${report.total}` : 'Nobody has an active saved search yet.',
        report.searching ? `Zero matches: ${report.zero} users (${pct(report.zeroShare)})` : '',
        `Match coach: ${coach.offered} suggestions offered, ${coach.accepted} applied, ${coach.dismissed} declined, ${coach.pending} waiting, ${coach.expired} expired`,
        '',
        table(report.distribution.map((bucket) => ({ matches: bucket.range, users: String(bucket.users) }))),
      ].filter((line, index) => line || index === 3).join('\n'));
      return 0;
    }
    if (area === 'retention') {
      const weeks = values.weeks === undefined ? 8 : Number(values.weeks);
      if (!Number.isInteger(weeks) || weeks < 2 || weeks > 26) throw new UsageError('--weeks must be a whole number from 2 to 26.');
      const report = await new RetentionService(store).report(weeks);
      const pct = (value: number | null) => (value === null ? '-' : `${Math.round(value * 100)}%`);
      print(report, () => [
        `Users: ${report.totalUsers} · active today ${report.active.day}, this week ${report.active.week}, last 30 days ${report.active.month}`
          + ` · stickiness (day/month) ${pct(report.active.stickiness)} · signups 7 d ${report.signups.week}, 30 d ${report.signups.month}`,
        '',
        'Share of each signup week still active N weeks later ("-" = not reached yet)',
        table(report.cohorts.map((cohort) => ({ cohort: cohort.week, users: String(cohort.users),
          ...Object.fromEntries(cohort.retained.map((value, index) => [`wk${index + 1}`, pct(value)])) }))),
        '',
        `Average: ${report.average.map((value, index) => `wk${index + 1} ${pct(value)}`).join(' · ')}`,
      ].join('\n'));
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

function accountRuntime(store: Awaited<ReturnType<typeof openDatabase>>) {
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
    const known = error instanceof UsageError || error instanceof UserAdminError || error instanceof BillingError || error instanceof SuggestionError
      || (error instanceof TypeError && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS'));
    process.stderr.write(`${known ? (error as Error).message : 'Unexpected error; nothing further was changed.'}\n`);
    if (!known) console.error(error);
    process.exitCode = 1;
  });
}

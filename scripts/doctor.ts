/**
 * `pnpm doctor`: checks this machine's JobPilot setup and says how to fix each problem.
 *
 *   pnpm doctor              configuration, files, database, tools (no network)
 *   pnpm doctor --network    also logs in to SMTP and reaches a local model server (costs nothing)
 *
 * Exit code 1 when anything is broken; warnings alone exit 0. Secrets are never printed.
 */
import { runPython } from '../packages/brain/src/run-python.ts';
import { accessSync, constants, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

type Level = 'ok' | 'warn' | 'fail';
interface Finding { level: Level; area: string; detail: string; fix?: string }

const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
const env = process.env;
const production = env.NODE_ENV === 'production';
const network = process.argv.includes('--network');
const findings: Finding[] = [];
const add = (level: Level, area: string, detail: string, fix?: string): void => { findings.push({ level, area, detail, ...(fix ? { fix } : {}) }); };

async function check(area: string, run: () => Promise<void> | void): Promise<void> {
  try { await run(); } catch (error) { add('fail', area, error instanceof Error ? error.message : String(error)); }
}

await check('Node.js', () => {
  const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
  if (major >= 24) add('ok', 'Node.js', process.versions.node);
  else if (major === 22 && minor >= 18) add('warn', 'Node.js', `${process.versions.node} works, but JobPilot targets 24+`, 'fnm install 24 && fnm use 24');
  else add('fail', 'Node.js', `${process.versions.node} is too old`, 'Install Node 24: curl -fsSL https://fnm.vercel.app/install | bash && fnm install 24');
});

await check('.env', () => {
  if (existsSync(resolve(root, '.env')) || production) add('ok', '.env', production ? 'production reads the environment' : 'found');
  else add('warn', '.env', 'not found; defaults are used', 'cp .env.example .env');
});

await check('Database', async () => {
  const path = resolve(root, env.JOBPILOT_DB_PATH || '.data/jobpilot.sqlite');
  mkdirSync(dirname(path), { recursive: true });
  accessSync(dirname(path), constants.W_OK);
  const { SqliteStore } = await import('../packages/persistence/src/sqlite-store.ts');
  const store = new SqliteStore(path); // Applies any pending migrations, exactly as the API does on start.
  const latest = Math.max(...readdirSync(resolve(root, 'packages/persistence/migrations')).map((name) => Number(name.slice(0, 3))).filter(Number.isFinite));
  const row = await store.queryOne<{ version: number }>('SELECT MAX(version) AS version FROM schema_migrations');
  const jobs = await store.queryOne<{ count: number }>('SELECT COUNT(*) AS count FROM jobs WHERE active = 1');
  store.close();
  if (Number(row?.version) !== latest) add('fail', 'Database', `schema ${row?.version}, expected ${latest}`, 'Start the API once (pnpm dev) to migrate.');
  else add('ok', 'Database', `${path} (schema ${latest}, ${jobs?.count ?? 0} active jobs)`);
});

await check('CV storage', () => {
  const dir = env.CV_STORAGE_DIR || resolve(root, '.private/cvs');
  if (production && !isAbsolute(dir)) return add('fail', 'CV storage', 'CV_STORAGE_DIR must be absolute in production');
  mkdirSync(dir, { recursive: true });
  accessSync(dir, constants.W_OK);
  add('ok', 'CV storage', dir);
});

await check('Encryption key', async () => {
  const { SecretBox } = await import('../packages/security/src/secret-box.ts');
  const box = SecretBox.fromEnv(env);
  if (box) add('ok', 'Encryption key', 'JOBPILOT_DATA_ENCRYPTION_KEY is valid');
  else add(production ? 'fail' : 'warn', 'Encryption key', 'not set; sensitive saved answers cannot be stored', 'pnpm -s data-key:generate, then put it in JOBPILOT_DATA_ENCRYPTION_KEY');
});

await check('Email', async () => {
  const { emailSenderFromEnv, SmtpEmailSender } = await import('../packages/email/src/email-sender.ts');
  const sender = emailSenderFromEnv(env, production);
  if (!sender) {
    return add(production ? 'fail' : 'warn', 'Email', production ? 'not configured; production will not start'
      : 'not configured; dev pages show "verify now" links instead', 'SMTP_HOST/SMTP_USER/SMTP_PASSWORD/EMAIL_FROM (docs/operations/email.md)');
  }
  if (network && sender instanceof SmtpEmailSender) {
    await sender.verify();
    return add('ok', 'Email', `SMTP login to ${env.SMTP_HOST} works`);
  }
  add('ok', 'Email', sender.kind === 'smtp' ? `SMTP via ${env.SMTP_HOST}${network ? '' : ' (login not tested; add --network)'}` : 'delivery webhook');
});

await check('AI model', async () => {
  const { AI_STAGE_NAMES, generatorFromEnv, OpenAiCompatibleTextGenerator, StagedTextGenerator, stageGeneratorFromEnv } = await import('../packages/generation/src/text-generation.ts');
  const config = generatorFromEnv(env);
  if (!config) {
    const hint = env.JOBPILOT_LLM_PROVIDER ? 'set JOBPILOT_LLM_DATA_USE_REVIEWED=true after reading the provider\'s data-use terms'
      : 'JOBPILOT_LLM_PROVIDER=gemini|openai|ollama|llamacpp|openai-compatible (docs/llm-strategy.md)';
    return add('warn', 'AI model', 'off; templates are used for drafts', hint);
  }
  const generator = config.generator instanceof StagedTextGenerator ? config.generator.main : config.generator;
  const label = generator instanceof OpenAiCompatibleTextGenerator ? `${generator.flavor} · ${generator.model}` : `gemini · ${generator.model}`;
  if (network && generator instanceof OpenAiCompatibleTextGenerator && (generator.flavor === 'ollama' || generator.flavor === 'llamacpp')) {
    const base = (env.JOBPILOT_LLM_BASE_URL || (generator.flavor === 'ollama' ? 'http://127.0.0.1:11434/v1' : 'http://127.0.0.1:8080/v1')).replace(/\/+$/, '');
    const response = await fetch(`${base}/models`, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
    if (!response?.ok) return add('fail', 'AI model', `${label}: no server at ${base}`, generator.flavor === 'ollama' ? `ollama serve, then ollama pull ${generator.model}` : 'llama-server -m <model.gguf> --port 8080');
  }
  const stages = AI_STAGE_NAMES.flatMap((stage) => { const own = stageGeneratorFromEnv(env, stage); return own ? [`${stage}: ${own.model}`] : []; });
  add('ok', 'AI model', `${[label, ...stages].join(', ')}, ${config.budget.limit} calls/day`);
});

await check('Recommendations', async () => {
  const { readAiScoresPerDay } = await import('../packages/composition/src/scoring-runtime.ts');
  const perDay = readAiScoresPerDay(env);
  const interval = Number(env.JOBPILOT_RECOMMENDATIONS_INTERVAL_MINUTES || 360);
  if (!Number.isInteger(interval) || interval < 0 || interval > 10_080) {
    return add('fail', 'Recommendations', 'JOBPILOT_RECOMMENDATIONS_INTERVAL_MINUTES must be 0-10080', 'e.g. JOBPILOT_RECOMMENDATIONS_INTERVAL_MINUTES=360');
  }
  add('ok', 'Recommendations', `${perDay ? `${perDay} AI scores per user per day` : 'estimates only'}, ${interval ? `worker re-scores every ${interval} min` : 'scored only on request'}`);
});

await check('Pipeline', async () => {
  const { readPipelineCaps } = await import('../packages/composition/src/scoring-runtime.ts');
  const caps = readPipelineCaps(env);
  const lanes = (name: string, fallback: number, max: number) => {
    const value = Number(env[name] || fallback);
    if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} must be 1-${max}`);
    return value;
  };
  const extraction = lanes('JOBPILOT_WORKER_CONCURRENCY', 2, 16);
  const browsers = lanes('JOBPILOT_PREFILL_CONCURRENCY', 1, 8);
  lanes('JOBPILOT_SCORING_CONCURRENCY', 4, 16);
  // Each Chrome needs roughly 300-500 MB; warn before a small VPS runs out of memory.
  const { totalmem } = await import('node:os');
  const needMb = browsers * 500 + 400;
  const haveMb = Math.round(totalmem() / 1024 / 1024);
  const detail = `${caps.preparePerDay} prepared and ${caps.fillPerDay} forms filled per user per day; ${extraction} page readers, ${browsers} browser${browsers === 1 ? '' : 's'}`;
  if (needMb > haveMb) return add('warn', 'Pipeline', `${detail}; ${browsers} browsers need about ${needMb} MB, this machine has ${haveMb} MB`, 'lower JOBPILOT_PREFILL_CONCURRENCY');
  add('ok', 'Pipeline', detail);
});

await check('Sign-in', () => {
  const origin = env.APP_ORIGIN;
  if (origin) {
    const url = new URL(origin);
    if (production && url.protocol !== 'https:' && url.hostname !== 'localhost') add('fail', 'Sign-in', 'APP_ORIGIN must be https in production');
  } else if (production) add('fail', 'Sign-in', 'APP_ORIGIN is required in production');
  const google = ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_OAUTH_REDIRECT_URI'].filter((name) => env[name]).length;
  if (google !== 0 && google !== 3) return add('fail', 'Sign-in', 'Google sign-in is half configured', 'Set all three GOOGLE_OAUTH_* variables, or none.');
  add('ok', 'Sign-in', `email and password${google === 3 ? ' + Google' : ''}${origin ? ` at ${origin}` : ''}`);
});

await check('Browser', async () => {
  const configured = env.JOBPILOT_CHROME_PATH;
  if (configured) {
    if (!existsSync(configured)) return add('fail', 'Browser', `JOBPILOT_CHROME_PATH=${configured} does not exist`, 'sudo dnf install chromium  (path: /usr/bin/chromium-browser)');
    return add('ok', 'Browser', configured);
  }
  const found = findChrome();
  if (found) add('ok', 'Browser', `${found} (auto-detected)`);
  else add('warn', 'Browser', 'no Chrome or Chromium found; form prefill will not run', 'sudo dnf install chromium, then JOBPILOT_CHROME_PATH=/usr/bin/chromium-browser');
});

await check('Form filling', async () => {
  const { enabledPrefillAdapters, PREFILL_ADAPTERS } = await import('../packages/browser-prefill/src/prefill-rehearsal.ts');
  const adapters = [...enabledPrefillAdapters(env)].map((id) => id.replace(/-rehearsal$/, ''));
  const unknown = (env.JOBPILOT_PREFILL_ADAPTERS ?? '').split(',').map((item) => item.trim()).filter((item) => item && !adapters.includes(item.replace(/-rehearsal$/, '')));
  if (unknown.length) add('warn', 'Form filling', `unknown in JOBPILOT_PREFILL_ADAPTERS: ${unknown.join(', ')}`, `use ${PREFILL_ADAPTERS.join(', ')}`);
  if (!adapters.length) return add('warn', 'Form filling', 'off; jobs stop at Ready and you apply by hand or with the extension', `JOBPILOT_PREFILL_ADAPTERS=${PREFILL_ADAPTERS.join(',')}`);
  const ai = env.JOBPILOT_PREFILL_AI_MAPPING === 'true';
  const { generatorFromEnv } = await import('../packages/generation/src/text-generation.ts');
  if (ai && !generatorFromEnv(env)) return add('warn', 'Form filling', `${adapters.join(', ')}; AI mapping is on but no model is configured`, 'set JOBPILOT_LLM_PROVIDER and JOBPILOT_LLM_MODEL (docs/llm-strategy.md)');
  add('ok', 'Form filling', `${adapters.join(', ')}; AI field mapping ${ai ? 'on' : 'off'}`);
});

await check('Warm intro search', async () => {
  const { searchFromEnv } = await import('../packages/outreach/src/search.ts');
  const search = searchFromEnv(env); // throws with a clear message when half-configured
  if (!search) return add('ok', 'Warm intro search', 'off (posting, chosen pages and manual entry still work)');
  add('ok', 'Warm intro search', `${search.provider}${search.provider === 'searxng' ? ` at ${env.JOBPILOT_SEARCH_URL}` : ''}`);
});

await check('Python', async () => {
  // Something that is not a PDF: a working reader answers that it cannot read it.
  try { await runPython('cv-pdf', 'x', 15_000); add('ok', 'Python', 'reads uploaded CVs'); }
  catch (error) { add('warn', 'Python', `CVs cannot be read: ${error instanceof Error ? error.message : 'not working'}`, 'pnpm python:install'); }
});

await check('Job collector', () => {
  const python = spawnSync('python3', ['-c', 'import httpx, sys; sys.path.insert(0, "services/collector"); from jobpilot_collector.collect_all import load_registry; print(len(load_registry()))'],
    { cwd: root, encoding: 'utf8', timeout: 20_000 });
  if (python.error) return add('warn', 'Job collector', 'python3 not found; jobs will not be collected', 'sudo dnf install python3');
  if (python.status !== 0) return add('warn', 'Job collector', /httpx/.test(python.stderr) ? 'httpx is not installed' : 'the source registry did not load',
    'python3 -m venv .venv && source .venv/bin/activate && pip install -r services/collector/requirements.txt');
  add('ok', 'Job collector', `${python.stdout.trim()} sources ready (pnpm collect)`);
});

await check('Privacy and terms', async () => {
  // /privacy and /terms name the operator and a contact address (docs/operations/legal.md).
  const { readOperator, renderLegal } = await import('../packages/legal/src/legal.ts');
  const operator = readOperator(env);
  renderLegal('privacy', env); renderLegal('terms', env); // throws on a broken template
  if (!operator.complete) {
    return add(production ? 'fail' : 'warn', 'Privacy and terms', 'operator name or privacy contact not set',
      'Set JOBPILOT_OPERATOR_NAME and JOBPILOT_PRIVACY_EMAIL; the policy must say who is responsible and how to reach them.');
  }
  add('ok', 'Privacy and terms', `${operator.name}, ${operator.email}`);
});

await check('Virus scanner', async () => {
  // Production refuses CV uploads without a verdict (docs/operations/virus-scanning.md).
  const { scannerFromEnv } = await import('../packages/storage/src/virus-scanner.ts');
  const scanner = scannerFromEnv({ ...env, JOBPILOT_CLAMAV_TIMEOUT_MS: '3000' }, production);
  if (!scanner) return add('ok', 'Virus scanner', 'off in development; CVs are stored as UNSCANNED_DEV');
  if (await scanner.ping()) return add('ok', 'Virus scanner', `${scanner.kind} is answering`);
  return add(production ? 'fail' : 'warn', 'Virus scanner', `${scanner.kind} is not answering; CV uploads ${production ? 'are refused' : 'will fail'}`,
    scanner.kind === 'clamd' ? 'docker compose ... ps clamav (it needs 1-2 minutes to load signatures after a start)' : 'run the clamav service and set JOBPILOT_CLAMAV_HOST');
});

await check('Word to PDF', async () => {
  // Word CVs are turned into PDFs by Gotenberg; production refuses Word uploads without it (docs/features/cv-files.md).
  const { converterFromEnv } = await import('../packages/storage/src/document-converter.ts');
  const converter = converterFromEnv(env);
  if (!converter) {
    return add(production ? 'warn' : 'ok', 'Word to PDF', production ? 'not configured: only PDF CVs can be uploaded' : 'off in development; Word CVs are stored without a PDF copy',
      production ? 'set JOBPILOT_GOTENBERG_URL=http://gotenberg:3000 (deploy/compose.production.yml does this)' : undefined);
  }
  if (await converter.ping()) return add('ok', 'Word to PDF', `${converter.kind} is answering`);
  return add(production ? 'fail' : 'warn', 'Word to PDF', `${converter.kind} is not answering; Word CV uploads ${production ? 'are refused' : 'will fail'}`,
    'docker compose ... ps gotenberg');
});

await check('Monitoring', async () => {
  // Validates the values the API and worker would refuse at startup, and says what is missing (docs/operations/monitoring.md).
  const { readMetricsToken } = await import('../packages/observability/src/metrics.ts');
  const { readHeartbeatUrl } = await import('../packages/observability/src/heartbeats.ts');
  const { readThresholds } = await import('../packages/observability/src/status.ts');
  readThresholds(env);
  const metrics = readMetricsToken(env);
  const pings = ['WORKER', 'COLLECTOR', 'BACKUP'].filter((name) => readHeartbeatUrl(`JOBPILOT_HEARTBEAT_URL_${name}`, env));
  const errors = env.SENTRY_DSN ? 'error reports on' : 'error reports off';
  const detail = `metrics ${metrics ? 'on' : 'off'}, ${pings.length}/3 heartbeat pings, ${errors}`;
  if (production && (!metrics || pings.length < 3)) {
    return add('warn', 'Monitoring', detail, 'Without these you learn about outages from users: set JOBPILOT_METRICS_TOKEN and the JOBPILOT_HEARTBEAT_URL_* pings (free at healthchecks.io).');
  }
  add('ok', 'Monitoring', detail);
});

await check('Billing', () => {
  const set = ['PAYSTACK_SECRET_KEY', 'PAYSTACK_PRO_PLAN_CODE', 'PAYSTACK_PRO_AMOUNT_KOBO'].filter((name) => env[name]).length;
  if (set === 0) add('ok', 'Billing', 'off (self-hosted, no limits)');
  else if (set === 3) add('ok', 'Billing', `Paystack (${env.PAYSTACK_SECRET_KEY?.startsWith('sk_live_') ? 'live' : 'test'} mode)`);
  else add('fail', 'Billing', 'Paystack is half configured', 'Set PAYSTACK_SECRET_KEY, PAYSTACK_PRO_PLAN_CODE and PAYSTACK_PRO_AMOUNT_KOBO, or none.');
});

await check('Theme', async () => {
  const { buildThemeStylesheet } = await import('../apps/api/src/http/theme-assets.ts');
  buildThemeStylesheet();
  add('ok', 'Theme', env.JOBPILOT_THEME_CSS ? `override ${env.JOBPILOT_THEME_CSS}` : 'default');
});

const icon = { ok: '✓', warn: '!', fail: '✗' } as const;
const width = Math.max(...findings.map((finding) => finding.area.length));
for (const finding of findings) {
  console.log(`${icon[finding.level]} ${finding.area.padEnd(width)}  ${finding.detail}`);
  if (finding.fix && finding.level !== 'ok') console.log(`  ${' '.repeat(width)}  → ${finding.fix}`);
}
const failed = findings.filter((finding) => finding.level === 'fail').length;
const warned = findings.filter((finding) => finding.level === 'warn').length;
console.log(`\n${failed ? `${failed} problem(s)` : 'Ready'}${warned ? `, ${warned} warning(s)` : ''}.`);
process.exitCode = failed ? 1 : 0;

/**
 * Where Stagehand looks when JOBPILOT_CHROME_PATH is unset: CHROME_PATH, then these names on PATH (Linux),
 * or the standard app locations (macOS). Kept in step with Stagehand's own lookup so the doctor agrees with it.
 */
function findChrome(): string | undefined {
  if (env.CHROME_PATH && existsSync(env.CHROME_PATH)) return env.CHROME_PATH;
  if (process.platform === 'darwin') {
    return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'].find((path) => existsSync(path));
  }
  const directories = (env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const name of ['google-chrome-stable', 'google-chrome', 'chromium-browser', 'chromium']) {
    for (const directory of directories) if (existsSync(join(directory, name))) return join(directory, name);
  }
  return undefined;
}

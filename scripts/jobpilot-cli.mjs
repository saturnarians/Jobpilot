#!/usr/bin/env node
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const settingsPath = resolve(root, '.jobpilot/settings.json');
const settingName = 'require-application-confirmation';
const envName = 'JOBPILOT_REQUIRE_APPLICATION_CONFIRMATION';
const defaults = { requireApplicationConfirmation: true };

function parseBoolean(value) {
  if (['true', '1', 'on'].includes(String(value).toLowerCase())) return true;
  if (['false', '0', 'off'].includes(String(value).toLowerCase())) return false;
  throw new Error('Value must be true or false.');
}
function fromJson(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Settings file must contain a JSON object.');
  if (value.requireApplicationConfirmation !== undefined && typeof value.requireApplicationConfirmation !== 'boolean') {
    throw new Error('requireApplicationConfirmation must be a boolean.');
  }
  return { ...defaults, ...value };
}
async function readLocal() {
  try { return fromJson(JSON.parse(await readFile(settingsPath, 'utf8'))); }
  catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw error;
  }
}
function resolved(local) {
  if (process.env[envName] !== undefined) return { value: parseBoolean(process.env[envName]), source: 'environment' };
  if (local.requireApplicationConfirmation !== undefined) return { value: local.requireApplicationConfirmation, source: 'local-file' };
  return { value: true, source: 'default' };
}
function showHelp() {
  console.log(`JobPilot CLI\n\nUsage:\n  pnpm jobpilot settings get ${settingName}\n  pnpm jobpilot settings set ${settingName} true|false\n  pnpm jobpilot settings get auto-submit\n  pnpm jobpilot settings set auto-submit true|false\n\nDefaults to confirmation required. Setting auto-submit=true is an opt-in preference only; it does not bypass adapter authorization, platform restrictions, missing fields, or required human verification.\n\nEnvironment override: ${envName}=true|false`);
}

try {
  const [group, action, key, rawValue] = process.argv.slice(2);
  if (!group || group === '--help' || group === '-h') { showHelp(); process.exit(0); }
  if (group !== 'settings' || !['get', 'set'].includes(action)) { showHelp(); process.exit(2); }
  const isAutoSubmit = key === 'auto-submit';
  if (!isAutoSubmit && key !== settingName) throw new Error(`Unknown setting: ${key ?? '(missing)'}`);

  if (action === 'get') {
    if (rawValue !== undefined) throw new Error('The get command does not accept a value.');
    const local = await readLocal();
    const effective = resolved(local);
    const value = isAutoSubmit ? !effective.value : effective.value;
    console.log(`${key}=${value} (source: ${effective.source})`);
    if (isAutoSubmit && value) console.log('Note: automatic submission is a preference only; currently no ATS adapter is approved for automatic submission.');
    process.exit(0);
  }

  if (rawValue === undefined) throw new Error('The set command requires true or false.');
  const value = parseBoolean(rawValue);
  const local = await readLocal();
  local.requireApplicationConfirmation = isAutoSubmit ? !value : value;
  await mkdir(dirname(settingsPath), { recursive: true });
  await writeFile(settingsPath, `${JSON.stringify(local, null, 2)}\n`, { mode: 0o600 });
  await chmod(settingsPath, 0o600);
  console.log(`Saved ${key}=${value} to ${settingsPath}`);
  if (isAutoSubmit && value) {
    console.log('Automatic submission preference enabled. This does not enable any adapter to submit; adapter authorization and all safety gates still apply.');
  }
  if (!isAutoSubmit && value) console.log('Candidate confirmation is required before final submission.');
} catch (error) {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

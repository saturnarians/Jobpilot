/**
 * Runs one task of the Python part (services/brain) in its own process: input on stdin, one JSON object on stdout.
 * The process gets no environment, so a hostile file that breaks it finds no keys, database or settings.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const VENV_PYTHON = `${ROOT}.venv/bin/python`;

export class PythonTimeoutError extends Error {
  constructor(task: string) { super(`Python task ${task} took too long.`); this.name = 'PythonTimeoutError'; }
}

/** Rejects when the process fails or answers with something other than JSON. The caller checks the answer's shape. */
export function runPython(task: string, input: Buffer | string, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const python = process.env.JOBPILOT_PYTHON || (existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3');
    const child = spawn(python, ['-m', 'jobpilot_brain', task], { cwd: `${ROOT}services/brain`, env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let problem = '';
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => { problem = (problem + chunk.toString()).slice(-2_000); });
    child.stdin.on('error', () => undefined); // the process ended before reading everything; 'close' reports why
    child.on('error', (error) => { clearTimeout(timer); reject(new Error(`Python could not start (${error.message}). Run: pnpm python:install`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new PythonTimeoutError(task));
      const missing = /ModuleNotFoundError: No module named '([\w.]+)'/.exec(problem)?.[1];
      if (missing) return reject(new Error(`The Python package ${missing} is missing. Run: pnpm python:install`));
      // Only the last line's error type: the rest can quote the input.
      if (code !== 0) return reject(new Error(`Python task ${task} failed: ${/^(\w+)(?::.*)?$/m.exec(problem.trim().split('\n').at(-1) ?? '')?.[1] ?? `exit ${code}`}`));
      try { resolve(JSON.parse(Buffer.concat(out).toString('utf8'))); } catch { reject(new Error(`Python task ${task} gave no answer.`)); }
    });
    child.stdin.end(input);
  });
}

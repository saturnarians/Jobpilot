/**
 * Virus scanning for uploaded CVs (docs/operations/virus-scanning.md).
 *
 * Production fails closed: a CV is stored only after a scanner says it is clean. Two scanners:
 *   - clamd (recommended): the ClamAV daemon in its own container (deploy/compose.production.yml), reached over TCP
 *     with the INSTREAM command. Signatures stay loaded, so a scan takes milliseconds.
 *   - clamscan: the ClamAV command line on the same machine. Loads every signature per file (~20 s, ~1 GB).
 *
 * The clamd protocol is small, so this is a dependency-free client rather than the npm `clamscan` package
 * (unmaintained since 2024). Reference: clamd(8), "INSTREAM" and "PING".
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type ScanResult = { clean: true } | { clean: false; signature: string };

export interface VirusScanner {
  readonly kind: 'clamd' | 'clamscan';
  /** Resolves with the verdict; rejects when the scanner can't give one (unreachable, timeout, error). */
  scan(bytes: Buffer): Promise<ScanResult>;
  /** True when the scanner is ready to scan. Never throws. */
  ping(): Promise<boolean>;
}

export class ScannerUnavailableError extends Error {
  constructor(reason: string) { super(`Virus scanner unavailable: ${reason}`); this.name = 'ScannerUnavailableError'; }
}

const CHUNK = 64 * 1024;

export class ClamdScanner implements VirusScanner {
  readonly kind = 'clamd' as const;
  private readonly host: string;
  private readonly port: number;
  private readonly timeoutMs: number;
  constructor(host: string, port = 3310, timeoutMs = 30_000) { this.host = host; this.port = port; this.timeoutMs = timeoutMs; }

  /** Sends one command (with optional INSTREAM body) and returns clamd's reply without the trailing NUL. */
  private exchange(command: 'zPING\0' | 'zINSTREAM\0', body?: Buffer): Promise<string> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: this.host, port: this.port });
      const parts: Buffer[] = [];
      let settled = false;
      const finish = (error: Error | null, reply?: string) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (error) reject(error); else resolve(reply!);
      };
      socket.setTimeout(this.timeoutMs, () => finish(new ScannerUnavailableError('timed out')));
      socket.once('error', (error) => finish(new ScannerUnavailableError(error.message)));
      socket.on('data', (data: Buffer) => {
        parts.push(data);
        const reply = Buffer.concat(parts);
        const end = reply.indexOf(0);
        if (end >= 0) finish(null, reply.subarray(0, end).toString('utf8'));
      });
      socket.once('end', () => finish(null, Buffer.concat(parts).toString('utf8').replace(/\0$/, '')));
      socket.once('connect', () => {
        socket.write(command);
        if (!body) return;
        // INSTREAM: each chunk is a 4-byte big-endian length followed by the bytes; a zero length ends the stream.
        for (let offset = 0; offset < body.length; offset += CHUNK) {
          const chunk = body.subarray(offset, offset + CHUNK);
          const size = Buffer.alloc(4);
          size.writeUInt32BE(chunk.length);
          socket.write(size);
          socket.write(chunk);
        }
        socket.write(Buffer.alloc(4));
      });
    });
  }

  async scan(bytes: Buffer): Promise<ScanResult> {
    return parseClamdReply(await this.exchange('zINSTREAM\0', bytes));
  }

  async ping(): Promise<boolean> {
    try { return (await this.exchange('zPING\0')).trim() === 'PONG'; } catch { return false; }
  }
}

/** "stream: OK" → clean; "stream: Eicar-Test-Signature FOUND" → infected; anything else (ERROR, size limit) → no verdict. */
export function parseClamdReply(reply: string): ScanResult {
  const text = reply.trim();
  if (/^stream: OK$/.test(text)) return { clean: true };
  const found = text.match(/^stream: (.+) FOUND$/);
  if (found) return { clean: false, signature: found[1].slice(0, 200) };
  throw new ScannerUnavailableError(text.endsWith('ERROR') ? `clamd error: ${text.slice(0, 120)}` : 'unexpected reply');
}

export class ClamscanScanner implements VirusScanner {
  readonly kind = 'clamscan' as const;
  private readonly binary: string;
  constructor(binary = 'clamscan') { this.binary = binary; }

  scan(bytes: Buffer): Promise<ScanResult> {
    const dir = mkdtempSync(join(tmpdir(), 'jobpilot-scan-'));
    const path = join(dir, 'upload');
    writeFileSync(path, bytes, { mode: 0o600 });
    return new Promise<ScanResult>((resolve, reject) => {
      // Exit codes: 0 clean, 1 virus found, 2 error.
      execFile(this.binary, ['--no-summary', '--infected', path], { timeout: 60_000 }, (error, stdout) => {
        // execFile puts the exit status in `code` (a number), or an errno string such as ENOENT when it couldn't run.
        const code: unknown = error ? (error as { code?: unknown }).code : 0;
        if (code === 0) resolve({ clean: true });
        else if (code === 1) resolve({ clean: false, signature: String(stdout).split(': ').pop()?.replace(/ FOUND\s*$/, '').trim().slice(0, 200) || 'unknown' });
        else reject(new ScannerUnavailableError(`clamscan failed (${String(code)})`));
      });
    }).finally(() => rmSync(dir, { recursive: true, force: true }));
  }

  ping(): Promise<boolean> {
    return new Promise((resolve) => execFile(this.binary, ['--version'], { timeout: 10_000 }, (error) => resolve(!error)));
  }
}

/**
 * JOBPILOT_CLAMAV_HOST set → clamd (port JOBPILOT_CLAMAV_PORT, default 3310). Otherwise in production → clamscan
 * on this machine. Otherwise (development) → no scanner: uploads are stored as UNSCANNED_DEV.
 */
export function scannerFromEnv(env: Record<string, string | undefined> = process.env, production = env.NODE_ENV === 'production'): VirusScanner | null {
  const host = env.JOBPILOT_CLAMAV_HOST?.trim();
  if (host) {
    const port = env.JOBPILOT_CLAMAV_PORT ? Number(env.JOBPILOT_CLAMAV_PORT) : 3310;
    if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('JOBPILOT_CLAMAV_PORT must be a port number.');
    const timeout = env.JOBPILOT_CLAMAV_TIMEOUT_MS ? Number(env.JOBPILOT_CLAMAV_TIMEOUT_MS) : 30_000;
    if (!Number.isInteger(timeout) || timeout < 1_000 || timeout > 300_000) throw new Error('JOBPILOT_CLAMAV_TIMEOUT_MS must be 1000-300000.');
    return new ClamdScanner(host, port, timeout);
  }
  return production ? new ClamscanScanner() : null;
}

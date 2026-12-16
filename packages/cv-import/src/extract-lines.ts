/**
 * Reads a CV file's text in a worker thread, so a hostile or huge file cannot block or exhaust the API process:
 * the worker gets a memory ceiling and is terminated after a timeout (docs/features/cv-import.md).
 */
import { Worker } from 'node:worker_threads';
import type { CvLine } from './parse-cv.ts';

export class CvTextUnreadableError extends Error {
  readonly reason: 'TIMEOUT' | 'FAILED' | 'NO_TEXT';
  constructor(reason: 'TIMEOUT' | 'FAILED' | 'NO_TEXT') { super(`CV text could not be read: ${reason}`); this.name = 'CvTextUnreadableError'; this.reason = reason; }
}

const WORKER_URL = new URL('./extract-worker.ts', import.meta.url);

export function extractCvLines(bytes: Buffer, kind: 'pdf' | 'docx', timeoutMs = 15_000): Promise<CvLine[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_URL, { resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 } });
    let settled = false;
    const finish = (action: () => void) => { if (settled) return; settled = true; clearTimeout(timer); void worker.terminate(); action(); };
    const timer = setTimeout(() => finish(() => reject(new CvTextUnreadableError('TIMEOUT'))), timeoutMs);
    worker.once('message', (message: { lines?: CvLine[]; error?: string }) => finish(() => {
      if (!message.lines) return reject(new CvTextUnreadableError('FAILED'));
      // Scanned CVs (images only) have no text layer: say so rather than importing nothing.
      if (message.lines.filter((line) => line.text.trim()).length < 3) return reject(new CvTextUnreadableError('NO_TEXT'));
      resolve(message.lines);
    }));
    worker.once('error', () => finish(() => reject(new CvTextUnreadableError('FAILED'))));
    worker.once('exit', () => finish(() => reject(new CvTextUnreadableError('FAILED'))));
    const copy = new Uint8Array(bytes);
    worker.postMessage({ kind, bytes: copy }, [copy.buffer]);
  });
}

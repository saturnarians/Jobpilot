/**
 * Word → PDF for uploaded CVs (docs/features/cv-files.md).
 *
 * The conversion runs in Gotenberg (https://gotenberg.dev, MIT): LibreOffice behind a small HTTP API, in its own
 * container on a network with no internet access. LibreOffice parsing an untrusted .doc is the risky step, so it
 * never runs inside the API process or the API's container.
 *
 * Off unless JOBPILOT_GOTENBERG_URL is set. The API only ever sends the file itself to the LibreOffice route: never a
 * URL to fetch, never a webhook. The answer must be a real PDF under MAX_PDF_BYTES, or it is refused.
 */
import { isLocalOrPrivateHost } from '../../generation/src/text-generation.ts';

export const MAX_PDF_BYTES = 15 * 1024 * 1024;
const CONVERT_TIMEOUT_MS = 60_000;

export interface DocumentConverter {
  readonly kind: 'gotenberg';
  /** A PDF made from the Word file. Rejects with ConverterUnavailableError or ConversionFailedError. */
  convertToPdf(bytes: Buffer, fileName: string): Promise<Buffer>;
  /** True when the converter answers its health check. Never throws. */
  ping(): Promise<boolean>;
}

/** The converter could not be reached or timed out: try again later. */
export class ConverterUnavailableError extends Error {
  constructor(reason: string) { super(`Document converter unavailable: ${reason}`); this.name = 'ConverterUnavailableError'; }
}

/** The converter answered but could not turn this file into a PDF (broken, encrypted or not really a Word file). */
export class ConversionFailedError extends Error {
  constructor(reason: string) { super(`Document conversion failed: ${reason}`); this.name = 'ConversionFailedError'; }
}

export class GotenbergConverter implements DocumentConverter {
  readonly kind = 'gotenberg' as const;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(baseUrl: string, fetchImpl: typeof fetch = fetch, timeoutMs = CONVERT_TIMEOUT_MS) {
    this.#base = baseUrl.replace(/\/+$/, '');
    this.#fetch = fetchImpl;
    this.#timeoutMs = timeoutMs;
  }

  async convertToPdf(bytes: Buffer, fileName: string): Promise<Buffer> {
    const form = new FormData();
    // LibreOffice picks the importer from the extension, so the name only needs the right one.
    const extension = fileName.toLowerCase().endsWith('.doc') ? '.doc' : '.docx';
    form.append('files', new Blob([new Uint8Array(bytes)]), `cv${extension}`);
    let response: Response;
    try {
      response = await this.#fetch(`${this.#base}/forms/libreoffice/convert`, { method: 'POST', body: form, signal: AbortSignal.timeout(this.#timeoutMs) });
    } catch (error) {
      throw new ConverterUnavailableError(error instanceof Error ? error.name : 'request failed');
    }
    if (response.status === 502 || response.status === 503 || response.status === 504) throw new ConverterUnavailableError(`HTTP ${response.status}`);
    if (!response.ok) throw new ConversionFailedError(`HTTP ${response.status}`);
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > MAX_PDF_BYTES) throw new ConversionFailedError('PDF too large');
    const pdf = Buffer.from(await response.arrayBuffer());
    if (pdf.length === 0 || pdf.length > MAX_PDF_BYTES) throw new ConversionFailedError('PDF empty or too large');
    if (pdf.subarray(0, 5).toString('ascii') !== '%PDF-') throw new ConversionFailedError('not a PDF');
    return pdf;
  }

  async ping(): Promise<boolean> {
    try {
      const response = await this.#fetch(`${this.#base}/health`, { signal: AbortSignal.timeout(5_000) });
      return response.ok;
    } catch { return false; }
  }
}

/**
 * JOBPILOT_GOTENBERG_URL, e.g. http://gotenberg:3000 in the production compose file. Plain http only to a service name
 * or private address (the converter is never on the internet); anything else must be https.
 */
export function converterFromEnv(env: Record<string, string | undefined> = process.env): DocumentConverter | null {
  const raw = env.JOBPILOT_GOTENBERG_URL?.trim();
  if (!raw) return null;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('JOBPILOT_GOTENBERG_URL must be a URL such as http://gotenberg:3000.'); }
  if (url.username || url.password || url.search || url.hash) throw new Error('JOBPILOT_GOTENBERG_URL must be just the address, such as http://gotenberg:3000.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalOrPrivateHost(url.hostname))) {
    throw new Error('JOBPILOT_GOTENBERG_URL must use https unless it is a private address such as http://gotenberg:3000.');
  }
  return new GotenbergConverter(url.href);
}

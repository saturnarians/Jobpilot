import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';

const MAX_REDIRECTS = 3;
const MAX_RESPONSE_BYTES = 1_000_000;
const REQUEST_TIMEOUT_MS = 8_000;
const DNS_TIMEOUT_MS = 5_000;

export class JobUrlError extends Error {
  constructor(message: string) { super(message); this.name = 'JobUrlError'; }
}

/**
 * Accepts public HTTPS web pages only. DNS is resolved before every connection and
 * the selected IPv4 address is pinned into the TLS request to prevent a second,
 * attacker-controlled DNS lookup between validation and connection.
 */
type PublicIpv4Resolver = (host: string) => Promise<string>;
type HtmlRequester = (url: URL, address: string, testTransport?: TestHttpsTransport) => Promise<{ status: number; location?: string; html: string }>;

/**
 * Loopback-only transport seam for the hermetic HTTPS acceptance harness.
 * It is rejected outside NODE_ENV=test and cannot change production defaults.
 */
interface TestHttpsTransport {
  port: number;
  ca: string;
  connectAddress: '127.0.0.1';
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
}

export async function validateJobUrl(input: string, resolver: PublicIpv4Resolver = resolvePublicIpv4): Promise<URL> {
  if (typeof input !== 'string' || input.length > 2_048) throw new JobUrlError('Job URL is invalid.');
  let url: URL;
  try { url = new URL(input); } catch { throw new JobUrlError('Enter a valid job-page URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) {
    throw new JobUrlError('Only public HTTPS job pages on the standard port are supported.');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host.endsWith('.') || isIP(host) !== 0 || host === 'localhost' ||
      host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') ||
      host.endsWith('.test') || host.endsWith('.invalid')) {
    throw new JobUrlError('This hostname is not allowed.');
  }
  url.hash = '';
  const address = await resolver(host);
  if (!isPublicIpv4(address)) throw new JobUrlError('The job-page hostname resolves to a restricted network address.');
  return url;
}

function isPublicIpv4(address: string): boolean {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2) || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a === 255) return false;
  return true;
}

async function resolvePublicIpv4(host: string): Promise<string> {
  let records: Array<{ address: string; family: number }>;
  let timeout: NodeJS.Timeout | undefined;
  try {
    records = await Promise.race([
      lookup(host, { all: true, family: 4, verbatim: true }),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new JobUrlError('The job-page hostname lookup timed out.')), DNS_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    if (error instanceof JobUrlError) throw error;
    throw new JobUrlError('The job-page hostname could not be resolved.');
  } finally {
    if (timeout) clearTimeout(timeout);
  }
  if (!records.length || records.some((record) => record.family !== 4 || !isPublicIpv4(record.address))) {
    throw new JobUrlError('The job-page hostname resolves to a restricted network address.');
  }
  return records[0].address;
}

export interface FetchedJobPage {
  finalUrl: string;
  html: string;
}

export async function fetchPublicJobPage(input: string, dependencies: { resolvePublicIpv4?: PublicIpv4Resolver; requestHtml?: HtmlRequester; testTransport?: TestHttpsTransport } = {}): Promise<FetchedJobPage> {
  if (dependencies.testTransport && process.env.NODE_ENV !== 'test') {
    throw new JobUrlError('The local HTTPS test transport is only available in test mode.');
  }
  const resolve = dependencies.resolvePublicIpv4 ?? resolvePublicIpv4;
  const request = dependencies.requestHtml ?? requestHtml;
  let current = await validateJobUrl(input, resolve);
  for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect++) {
    const pinnedAddress = await resolve(current.hostname);
    if (!isPublicIpv4(pinnedAddress)) throw new JobUrlError('The job-page hostname resolves to a restricted network address.');
    const result = await request(current, pinnedAddress, dependencies.testTransport);
    if (result.status >= 300 && result.status < 400) {
      if (!result.location || redirect === MAX_REDIRECTS) throw new JobUrlError('The job page redirected too many times.');
      try { current = await validateJobUrl(new URL(result.location, current).toString(), resolve); }
      catch { throw new JobUrlError('The job page redirected to an unsupported address.'); }
      continue;
    }
    if (result.status !== 200) throw new JobUrlError('The job page could not be retrieved.');
    return { finalUrl: current.toString(), html: result.html };
  }
  throw new JobUrlError('The job page could not be retrieved.');
}

function requestHtml(url: URL, address: string, testTransport?: TestHttpsTransport): Promise<{ status: number; location?: string; html: string }> {
  const port = testTransport?.port ?? 443;
  const maxResponseBytes = testTransport?.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  const requestTimeoutMs = testTransport?.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  if (testTransport && (!Number.isInteger(port) || port < 1 || port > 65_535 || !testTransport.ca || testTransport.connectAddress !== '127.0.0.1')) {
    return Promise.reject(new JobUrlError('The local HTTPS test transport configuration is invalid.'));
  }
  return new Promise((resolve, reject) => {
    const request = httpsRequest({
      protocol: 'https:',
      hostname: url.hostname,
      port,
      ...(testTransport ? { ca: testTransport.ca } : {}),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      agent: false,
      headers: {
        'user-agent': 'JobPilotJobPreview/1.0 (+https://jobpilot.app; user-initiated job preview)',
        accept: 'text/html,application/xhtml+xml;q=0.9',
        'accept-encoding': 'identity',
      },
      // Pin the already-validated address; never let the HTTP client resolve DNS again.
      lookup: ((_hostname: string, options: { all?: boolean }, callback: (
        error: NodeJS.ErrnoException | null,
        address: string | Array<{ address: string; family: number }>,
        family?: number,
      ) => void) => {
        const pinnedAddress = testTransport?.connectAddress ?? address;
        // Node may request all DNS answers for Happy Eyeballs; preserve that callback contract.
        if (options?.all) callback(null, [{ address: pinnedAddress, family: 4 }]);
        else callback(null, pinnedAddress, 4);
      }) as never,
    }, (response) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (status >= 300 && status < 400) {
        response.resume();
        resolve({ status, location, html: '' });
        return;
      }
      const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
      const declaredLength = Number(response.headers['content-length'] ?? 0);
      if (status !== 200 || (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) ||
          (declaredLength > 0 && declaredLength > maxResponseBytes)) {
        response.destroy();
        reject(new JobUrlError('The destination did not return a supported HTML job page.'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > maxResponseBytes) {
          response.destroy(new JobUrlError('The job page exceeded the maximum response size.'));
          return;
        }
        chunks.push(buffer);
      });
      response.on('end', () => resolve({ status, location, html: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    request.setTimeout(requestTimeoutMs, () => request.destroy(new JobUrlError('The job page request timed out.')));
    request.on('error', reject);
    request.end();
  });
}

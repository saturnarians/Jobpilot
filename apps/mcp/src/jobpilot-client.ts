/**
 * HTTP client for the JobPilot API, used by the MCP server. Authenticates with a personal access token (jp_pat_…)
 * created on /account; the server limits such tokens to job search and the remote-apply request API.
 */

export class JobPilotApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.name = 'JobPilotApiError'; this.status = status; this.code = code; }
}

const TOKEN_RE = /^jp_pat_[A-Za-z0-9_-]{43}$/;
const TIMEOUT_MS = 20_000;

export interface JobPilotClientOptions { baseUrl: string; token: string; fetchImpl?: typeof fetch }

export class JobPilotClient {
  private readonly baseUrl: URL;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: JobPilotClientOptions) {
    let base: URL;
    try { base = new URL(options.baseUrl); } catch { throw new Error('JOBPILOT_URL must be the address of your JobPilot server, for example https://jobpilot.example.com'); }
    const local = base.hostname === 'localhost' || base.hostname === '127.0.0.1' || base.hostname === '[::1]';
    // The token goes in every request; plain HTTP is only acceptable on this machine.
    if (base.protocol !== 'https:' && !(base.protocol === 'http:' && local)) throw new Error('JOBPILOT_URL must use https (http is allowed only for localhost).');
    if (base.username || base.password) throw new Error('JOBPILOT_URL must not contain a username or password.');
    if (!TOKEN_RE.test(options.token)) throw new Error('JOBPILOT_TOKEN must be a personal access token from JobPilot → Account → Access tokens (it starts with jp_pat_).');
    this.baseUrl = base;
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Where the user opens a page of their JobPilot. */
  pageUrl(path: string): string { return new URL(path, this.baseUrl).toString(); }

  async json<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const response = await this.send(method, path, body);
    const payload = await response.json().catch(() => null) as { data?: T; error?: { code?: string; message?: string } } | null;
    if (!response.ok) throw new JobPilotApiError(response.status, payload?.error?.code ?? 'HTTP_ERROR', payload?.error?.message ?? `JobPilot answered ${response.status}.`);
    return payload?.data as T;
  }

  /** Raw bytes (screenshots); null on 404. */
  async bytes(path: string): Promise<Uint8Array | null> {
    const response = await this.send('GET', path);
    if (response.status === 404) return null;
    if (!response.ok) throw new JobPilotApiError(response.status, 'HTTP_ERROR', `JobPilot answered ${response.status}.`);
    return new Uint8Array(await response.arrayBuffer());
  }

  private async send(method: string, path: string, body?: unknown): Promise<Response> {
    const url = new URL(path, this.baseUrl);
    if (url.origin !== this.baseUrl.origin) throw new Error('Refusing to send the token to another origin.');
    try {
      return await this.fetchImpl(url, {
        method, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { authorization: `Bearer ${this.token}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      throw new JobPilotApiError(0, 'UNREACHABLE', `Could not reach JobPilot at ${this.baseUrl.origin} (${error instanceof Error ? error.name : 'network error'}).`);
    }
  }
}

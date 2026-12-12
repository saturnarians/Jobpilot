/**
 * JobPilot MCP server (docs/features/remote-apply.md §MCP): lets an AI assistant (Claude Desktop, Claude Code, Cursor,
 * any MCP client) search jobs, send job links for a fill, read the review, and approve the submit after the user agreed.
 *
 * Protocol: MCP over stdio, newline-delimited JSON-RPC 2.0 (https://modelcontextprotocol.io/specification). Only the
 * tools capability is offered. Written against the spec directly instead of the official SDK, which would bring
 * express, hono and a dozen other packages into this repository for three methods; switch to the SDK if JobPilot
 * needs resources, prompts, sampling or the Streamable HTTP transport.
 *
 * Safety: the server holds no rules of its own. The JobPilot API enforces scopes, tenant isolation, plan limits and
 * every submit gate; approve_submission is refused there unless the reviewed fill is complete and still matches.
 */
import { JobPilotApiError, type JobPilotClient } from './jobpilot-client.ts';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const SERVER_INFO = { name: 'jobpilot', title: 'JobPilot', version: '0.1.0' };

type JsonRpcId = string | number;
interface JsonRpcRequest { jsonrpc: '2.0'; id?: JsonRpcId | null; method: string; params?: Record<string, unknown> }
type JsonRpcResponse = { jsonrpc: '2.0'; id: JsonRpcId | null; result: unknown } | { jsonrpc: '2.0'; id: JsonRpcId | null; error: { code: number; message: string } };
type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
interface ToolResult { content: Content[]; isError?: boolean; structuredContent?: Record<string, unknown> }

interface Tool {
  name: string; title: string; description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run: (client: JobPilotClient, args: Record<string, unknown>) => Promise<ToolResult>;
}

const ID_SCHEMA = { type: 'string', pattern: '^[0-9a-fA-F-]{36}$', description: 'The application id returned by apply_to_job or list_applications.' };

const TOOLS: Tool[] = [
  {
    name: 'search_jobs', title: 'Search jobs',
    description: 'Search the jobs JobPilot collected from public job boards. Returns title, company, location and the posting link for each match.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      query: { type: 'string', maxLength: 100, description: 'Words to match in the title, company or description, e.g. "backend engineer".' },
      location: { type: 'string', maxLength: 100, description: 'City or country, e.g. "Lagos".' },
      remote_only: { type: 'boolean', description: 'Only remote roles.' },
      limit: { type: 'integer', minimum: 1, maximum: 20, description: 'How many results (default 10).' } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (client, args) => {
      const params = new URLSearchParams({ limit: String(integer(args.limit, 10, 1, 20)) });
      const query = text(args.query, 100); const location = text(args.location, 100);
      if (query) params.set('query', query);
      if (location) params.set('location', location);
      if (args.remote_only === true) params.set('workMode', 'REMOTE');
      const data = await client.json<{ items?: Job[] } | Job[]>('GET', `/api/v1/jobs?${params}`);
      const jobs = Array.isArray(data) ? data : data?.items ?? [];
      if (!jobs.length) return ok('No jobs matched. Try fewer or broader words.');
      return ok(jobs.map((job, index) => `${index + 1}. ${job.title} — ${job.company}${job.location ? ` (${job.location})` : ''}\n   ${job.applyUrl ?? job.sourceUrl ?? ''}`).join('\n'),
        { jobs: jobs.map((job) => ({ id: job.id, title: job.title, company: job.company, location: job.location ?? null, url: job.applyUrl ?? job.sourceUrl ?? null })) });
    },
  },
  {
    name: 'apply_to_job', title: 'Fill an application',
    description: 'Send a job posting or application form link to JobPilot. JobPilot reads the job and fills the form on its server with the user\'s confirmed facts and CV. It never submits: the result is a review. Only call this when the user asked to apply to this job. Then call get_application to follow progress (usually one to two minutes).',
    inputSchema: { type: 'object', additionalProperties: false, required: ['url'], properties: { url: { type: 'string', maxLength: 2048, description: 'The https link of the job posting or application form.' } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: async (client, args) => {
      const url = text(args.url, 2048);
      if (!url) return fail('Give the job link in "url".');
      const request = await client.json<Request>('POST', '/api/v1/remote-apply/requests', { url });
      return ok(`Application ${request.id}: ${describe(request.state)}. JobPilot is reading the job and filling the form; nothing is submitted. Call get_application with this id in a minute.`,
        { id: request.id, state: request.state });
    },
  },
  {
    name: 'get_application', title: 'Get an application',
    description: 'The current state of one application: whether the form is filled, which fields need the user, whether it can be submitted, and for email applications a ready draft (to, subject, body) the user can send. Set include_screenshot to see the filled form; show it to the user before asking them to approve.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: ID_SCHEMA,
      include_screenshot: { type: 'boolean', description: 'Attach a screenshot of the filled form (contains the user\'s personal details).' } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (client, args) => {
      const id = uuid(args.id);
      if (!id) return fail('Give the application id in "id".');
      const view = await client.json<View>('GET', `/api/v1/remote-apply/requests/${id}`);
      const content: Content[] = [{ type: 'text', text: renderView(view) }];
      if (args.include_screenshot === true && view.hasScreenshot) {
        const png = await client.bytes(`/api/v1/remote-apply/requests/${id}/screenshot`);
        if (png) content.push({ type: 'image', data: Buffer.from(png).toString('base64'), mimeType: 'image/png' });
      }
      return { content, structuredContent: { id: view.id, state: view.state, canApprove: view.canApprove, approveBlockedReason: view.approveBlockedReason,
        formUrl: view.formUrl, job: view.job, fill: view.fill, email: view.email, aiAnswers: view.aiAnswers ?? [] } };
    },
  },
  {
    name: 'list_applications', title: 'List applications',
    description: 'The user\'s most recent applications sent through Telegram or an assistant, newest first, with their state.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many (default 10).' } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async (client, args) => {
      const list = await client.json<Request[]>('GET', `/api/v1/remote-apply/requests?limit=${integer(args.limit, 10, 1, 50)}`);
      if (!list.length) return ok('No applications yet.');
      return ok(list.map((item) => `${item.id}  ${describe(item.state)}  ${item.sourceUrl}`).join('\n'), { applications: list.map(({ id, state, sourceUrl }) => ({ id, state, sourceUrl })) });
    },
  },
  {
    name: 'approve_submission', title: 'Submit a reviewed application',
    description: 'Submits an application the user has reviewed. Call this ONLY after showing the user the filled form (get_application with include_screenshot) and the user explicitly said to submit this application. JobPilot fills the form once more and submits only if it matches the reviewed fill exactly; then call get_application for the outcome. It cannot be undone.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: ID_SCHEMA } },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    run: async (client, args) => {
      const id = uuid(args.id);
      if (!id) return fail('Give the application id in "id".');
      const request = await client.json<Request>('POST', `/api/v1/remote-apply/requests/${id}/approve`, {});
      return ok(`Submitting application ${request.id}. Call get_application in a minute for the confirmation.`, { id: request.id, state: request.state });
    },
  },
  {
    name: 'skip_application', title: 'Skip an application',
    description: 'Marks an application as not wanted. Nothing is submitted.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: ID_SCHEMA } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (client, args) => {
      const id = uuid(args.id);
      if (!id) return fail('Give the application id in "id".');
      const request = await client.json<Request>('POST', `/api/v1/remote-apply/requests/${id}/skip`, {});
      return ok(`Skipped application ${request.id}. Nothing was submitted.`, { id: request.id, state: request.state });
    },
  },
];

export class McpServer {
  private readonly client: JobPilotClient;
  private protocolVersion: string | null = null;
  constructor(client: JobPilotClient) { this.client = client; }

  /** Handles one line from stdin; returns the line to write to stdout, or null for notifications. */
  async handleLine(line: string): Promise<string | null> {
    let message: unknown;
    try { message = JSON.parse(line); } catch { return JSON.stringify(errorResponse(null, -32700, 'Parse error')); }
    if (Array.isArray(message)) {
      // JSON-RPC batches (protocol 2025-03-26 and earlier).
      if (!message.length) return JSON.stringify(errorResponse(null, -32600, 'Invalid Request'));
      const responses = (await Promise.all(message.map((item) => this.handle(item)))).filter((item): item is JsonRpcResponse => item !== null);
      return responses.length ? JSON.stringify(responses) : null;
    }
    const response = await this.handle(message);
    return response ? JSON.stringify(response) : null;
  }

  private async handle(message: unknown): Promise<JsonRpcResponse | null> {
    if (!isRequest(message)) return errorResponse(validId(message) ? (message as { id: JsonRpcId }).id : null, -32600, 'Invalid Request');
    const id = message.id;
    const notification = id === undefined || id === null;
    if (notification) return null; // notifications/initialized, notifications/cancelled… need no answer
    switch (message.method) {
      case 'initialize': {
        const requested = typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : '';
        this.protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
        return { jsonrpc: '2.0', id, result: { protocolVersion: this.protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO,
          instructions: 'JobPilot fills job applications for the user to review. Never call approve_submission unless the user saw the filled form and explicitly asked to submit that application.' } };
      }
      case 'ping': return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ run: _run, ...tool }) => tool) } };
      case 'tools/call': {
        const name = message.params?.name;
        const tool = TOOLS.find((item) => item.name === name);
        if (!tool) return errorResponse(id, -32602, `Unknown tool: ${String(name).slice(0, 60)}`);
        const args = message.params?.arguments;
        if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) return errorResponse(id, -32602, 'arguments must be an object');
        const unknown = Object.keys(args ?? {}).filter((key) => !(key in tool.inputSchema.properties));
        if (unknown.length) return { jsonrpc: '2.0', id, result: fail(`Unknown argument(s): ${unknown.join(', ')}.`) };
        try { return { jsonrpc: '2.0', id, result: await tool.run(this.client, (args ?? {}) as Record<string, unknown>) }; }
        catch (error) {
          // Tool failures are results the model can read and act on, not protocol errors (MCP spec, tools §Error handling).
          if (error instanceof JobPilotApiError) return { jsonrpc: '2.0', id, result: fail(apiErrorText(error)) };
          return { jsonrpc: '2.0', id, result: fail('The JobPilot MCP server hit an unexpected error.') };
        }
      }
      default: return errorResponse(id, -32601, `Method not found: ${message.method.slice(0, 60)}`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------

interface Job { id: string; title: string; company: string; location?: string | null; applyUrl?: string | null; sourceUrl?: string | null }
interface Request { id: string; state: string; sourceUrl: string }
interface View extends Request {
  message: string | null; job: { title: string; company: string } | null; formUrl: string | null; hasScreenshot: boolean; canApprove: boolean; approveBlockedReason: string | null;
  fill: { filled: number; verified: number; total: number; aiDrafted: number; needsYou: string[] } | null;
  email: { to: string; subject: string; body: string; gmailUrl: string } | null;
  aiAnswers?: Array<{ question: string; answer: string }>;
}

function renderView(view: View): string {
  const lines = [`Application ${view.id}: ${describe(view.state)}`];
  lines.push(view.job ? `Job: ${view.job.title} at ${view.job.company}` : `Link: ${view.sourceUrl}`);
  if (view.message) lines.push(view.message);
  if (view.fill) lines.push(`Filled ${view.fill.filled} of ${view.fill.total} fields (${view.fill.verified} checked).`);
  if (view.fill?.needsYou.length) lines.push(`Needs the user's answer: ${view.fill.needsYou.join('; ')}`);
  if (view.aiAnswers?.length) {
    lines.push('Answers JobPilot wrote with AI from the user\'s facts. Show them to the user word for word before asking to submit:');
    for (const item of view.aiAnswers) lines.push(`Q: ${item.question}`, `A: ${item.answer}`);
  } else if (view.fill?.aiDrafted) lines.push(`${view.fill.aiDrafted} answer(s) were drafted by AI and must be read by the user on the form.`);
  if (view.formUrl) lines.push(`Form: ${view.formUrl}`);
  if (view.state === 'REVIEW') {
    lines.push(view.canApprove
      ? 'Ready to submit. Show the user the filled form and ask whether to submit it. Only if they say yes, call approve_submission.'
      : `Cannot be submitted from here: ${view.approveBlockedReason ?? 'open the form to submit it yourself.'}`);
  }
  if (view.email) {
    lines.push('This job takes applications by email. A draft is ready; the user attaches their CV and sends it themselves.',
      `To: ${view.email.to}`, `Subject: ${view.email.subject}`, `Body:\n${view.email.body}`, `Open in Gmail: ${view.email.gmailUrl}`,
      'If you have a Gmail tool, you may create this draft there for the user to review; do not send it without their OK.');
  }
  return lines.join('\n');
}

function describe(state: string): string {
  return ({ RECEIVED: 'received', EXTRACTING: 'reading the job', FILLING: 'filling the form', REVIEW: 'filled, waiting for the user\'s review', SUBMITTING: 'submitting',
    SUBMITTED: 'submitted (confirmed by the employer\'s page)', SUBMISSION_UNKNOWN: 'submission not confirmed: the user should check their email or the portal',
    NEEDS_YOU: 'needs the user', EMAIL_APPLY: 'apply by email', SKIPPED: 'skipped', FAILED: 'failed (nothing was submitted)' } as Record<string, string>)[state] ?? state;
}

function apiErrorText(error: JobPilotApiError): string {
  if (error.status === 401) return 'JobPilot refused the token (invalid, expired or revoked). Create a new one at JobPilot → Account → Access tokens.';
  if (error.status === 403 && error.code === 'SCOPE_INVALID') return 'This token is not allowed to do that. Create a token with the needed permission on the Account page.';
  return error.message;
}

const ok = (textValue: string, structuredContent?: Record<string, unknown>): ToolResult => ({ content: [{ type: 'text', text: textValue }], ...(structuredContent ? { structuredContent } : {}) });
const fail = (textValue: string): ToolResult => ({ content: [{ type: 'text', text: textValue }], isError: true });
const text = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const uuid = (value: unknown) => typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value.trim()) ? value.trim().toLowerCase() : null;
const integer = (value: unknown, fallback: number, min: number, max: number) => typeof value === 'number' && Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
const validId = (value: unknown) => !!value && typeof value === 'object' && ['string', 'number'].includes(typeof (value as { id?: unknown }).id);
function isRequest(value: unknown): value is JsonRpcRequest {
  if (!value || typeof value !== 'object') return false;
  const message = value as Record<string, unknown>;
  const id = message.id;
  return message.jsonrpc === '2.0' && typeof message.method === 'string' && (id === undefined || id === null || typeof id === 'string' || typeof id === 'number')
    && (message.params === undefined || (typeof message.params === 'object' && message.params !== null));
}
const errorResponse = (id: JsonRpcId | null, code: number, message: string): JsonRpcResponse => ({ jsonrpc: '2.0', id, error: { code, message } });

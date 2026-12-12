import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { McpServer, SUPPORTED_PROTOCOL_VERSIONS } from '../apps/mcp/src/mcp-server.ts';
import { JobPilotClient } from '../apps/mcp/src/jobpilot-client.ts';
import { signUp, startApi } from './support/start-api.ts';

const TOKEN = `jp_pat_${'A'.repeat(43)}`;
const ID = '0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b';

function fakeApi(routes: Record<string, (init: RequestInit) => Response>) {
  const calls: Array<{ method: string; url: string; body: unknown; auth: string | null }> = [];
  const fetchImpl = (async (input: URL | string, init: RequestInit) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    calls.push({ method, url: url.pathname + url.search, body: init.body ? JSON.parse(String(init.body)) : undefined, auth: new Headers(init.headers).get('authorization') });
    const handler = routes[`${method} ${url.pathname}`];
    return handler ? handler(init) : new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Route not found.' } }), { status: 404 });
  }) as unknown as typeof fetch;
  return { calls, client: new JobPilotClient({ baseUrl: 'https://jobpilot.example', token: TOKEN, fetchImpl }) };
}
const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status });
const call = async (server: McpServer, method: string, params?: unknown, id: number | string = 1) => JSON.parse((await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method, params })))!);

test('speaks MCP: version negotiation, ping, tool list, and JSON-RPC errors', async () => {
  const server = new McpServer(fakeApi({}).client);
  const init = await call(server, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  assert.equal(init.result.serverInfo.name, 'jobpilot');
  assert.equal((await call(server, 'initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
  assert.equal(await server.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })), null, 'notifications get no answer');
  assert.deepEqual((await call(server, 'ping', undefined, 'p')).result, {});
  const tools = (await call(server, 'tools/list')).result.tools as Array<{ name: string; inputSchema: { type: string }; annotations: Record<string, boolean> }>;
  assert.deepEqual(tools.map((tool) => tool.name), ['search_jobs', 'apply_to_job', 'get_application', 'list_applications', 'approve_submission', 'skip_application']);
  assert.ok(tools.every((tool) => tool.inputSchema.type === 'object' && !('run' in tool)));
  assert.equal(tools.find((tool) => tool.name === 'approve_submission')?.annotations.destructiveHint, true);
  assert.equal(tools.find((tool) => tool.name === 'search_jobs')?.annotations.readOnlyHint, true);

  assert.equal(JSON.parse((await server.handleLine('{not json'))!).error.code, -32700);
  assert.equal(JSON.parse((await server.handleLine(JSON.stringify({ jsonrpc: '1.0', id: 3, method: 'ping' })))!).error.code, -32600);
  assert.equal((await call(server, 'resources/list')).error.code, -32601);
  assert.equal((await call(server, 'tools/call', { name: 'rm_rf' })).error.code, -32602);
  assert.equal((await call(server, 'tools/call', { name: 'search_jobs', arguments: [] })).error.code, -32602);
  const batch = JSON.parse((await server.handleLine(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }])))!);
  assert.deepEqual(batch, [{ jsonrpc: '2.0', id: 1, result: {} }]);
});

test('tools call the JobPilot API with the token and turn API refusals into readable tool errors', async () => {
  const view = { id: ID, state: 'REVIEW', sourceUrl: 'https://jobs.lever.co/acme/1', message: 'Filled.', job: { title: 'Platform Engineer', company: 'Acme' },
    formUrl: 'https://jobs.lever.co/acme/1/apply', hasScreenshot: true, canApprove: true, approveBlockedReason: null,
    fill: { filled: 2, verified: 2, total: 2, aiDrafted: 0, needsYou: [] }, email: null };
  const { calls, client } = fakeApi({
    'GET /api/v1/jobs': json(200, { data: [{ id: 'job-1', title: 'Backend Engineer', company: 'Example Co', location: 'Remote', applyUrl: 'https://jobs.example/apply/1' }] }),
    'POST /api/v1/remote-apply/requests': json(202, { data: { id: ID, state: 'RECEIVED', sourceUrl: 'https://jobs.lever.co/acme/1' } }),
    [`GET /api/v1/remote-apply/requests/${ID}`]: json(200, { data: view }),
    [`GET /api/v1/remote-apply/requests/${ID}/screenshot`]: () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 }),
    [`POST /api/v1/remote-apply/requests/${ID}/approve`]: json(409, { error: { code: 'CONFLICT', message: 'This application is already being submitted.' } }),
    'GET /api/v1/remote-apply/requests': json(401, { error: { code: 'TOKEN_INVALID', message: 'x' } }),
  });
  const server = new McpServer(client);
  const tool = async (name: string, args: Record<string, unknown>) => (await call(server, 'tools/call', { name, arguments: args })).result;

  const search = await tool('search_jobs', { query: 'backend', location: 'Lagos', remote_only: true, limit: 99 });
  assert.equal(calls.at(-1)!.url, '/api/v1/jobs?limit=20&query=backend&location=Lagos&workMode=REMOTE');
  assert.equal(calls.at(-1)!.auth, `Bearer ${TOKEN}`);
  assert.match(search.content[0].text, /1\. Backend Engineer — Example Co \(Remote\)\n {3}https:\/\/jobs\.example\/apply\/1/);
  assert.equal(search.structuredContent.jobs[0].id, 'job-1');

  const applied = await tool('apply_to_job', { url: ' https://jobs.lever.co/acme/1 ' });
  assert.deepEqual(calls.at(-1)!.body, { url: 'https://jobs.lever.co/acme/1' });
  assert.match(applied.content[0].text, /nothing is submitted/);
  assert.equal((await tool('apply_to_job', {})).isError, true);

  const got = await tool('get_application', { id: ID.toUpperCase(), include_screenshot: true });
  assert.match(got.content[0].text, /Platform Engineer at Acme[\s\S]*Only if they say yes, call approve_submission/);
  assert.deepEqual(got.content[1], { type: 'image', data: Buffer.from([137, 80, 78, 71]).toString('base64'), mimeType: 'image/png' });
  assert.equal(got.structuredContent.canApprove, true);
  assert.equal((await tool('get_application', { id: '../../account/export' })).isError, true);

  const refused = await tool('approve_submission', { id: ID });
  assert.deepEqual([refused.isError, refused.content[0].text], [true, 'This application is already being submitted.']);
  const unauthorized = await tool('list_applications', {});
  assert.match(unauthorized.content[0].text, /refused the token/);
  assert.equal((await tool('skip_application', { id: ID, force: true })).isError, true, 'unknown arguments are refused');
});

test('the client keeps the token on its own origin and refuses unsafe settings', async () => {
  assert.throws(() => new JobPilotClient({ baseUrl: 'http://jobpilot.example', token: TOKEN }), /https/);
  assert.throws(() => new JobPilotClient({ baseUrl: 'https://u:p@jobpilot.example', token: TOKEN }), /username or password/);
  assert.throws(() => new JobPilotClient({ baseUrl: 'https://jobpilot.example', token: 'secret' }), /jp_pat_/);
  assert.doesNotThrow(() => new JobPilotClient({ baseUrl: 'http://127.0.0.1:3000', token: TOKEN }));
  const client = new JobPilotClient({ baseUrl: 'https://jobpilot.example', token: TOKEN, fetchImpl: (async () => { throw new TypeError('offline'); }) as unknown as typeof fetch });
  await assert.rejects(client.json('GET', 'https://evil.example/steal'), /another origin/);
  await assert.rejects(client.json('GET', '/api/v1/jobs'), (error: Error) => /Could not reach JobPilot/.test(error.message) && !error.message.includes(TOKEN));
});

test('end to end: an MCP client process sends a job link through a real JobPilot API', async (t) => {
  const api = await startApi();
  t.after(() => api.stop());
  const cookie = await signUp(api.base, 'mcp-e2e@example.com');
  const created = await fetch(`${api.base}/api/v1/api-tokens`, { method: 'POST', headers: { cookie, origin: api.base, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'MCP test', scopes: ['jobs:read', 'applications:read', 'applications:write'] }) });
  const token = (await created.json() as { data: { token: string } }).data.token;

  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'apps/mcp/src/main.ts'], {
    cwd: process.cwd(), env: { ...process.env, JOBPILOT_URL: api.base, JOBPILOT_TOKEN: token }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const answers = createInterface({ input: child.stdout });
  const pending = new Map<number, (value: any) => void>();
  answers.on('line', (line) => { const message = JSON.parse(line); pending.get(message.id)?.(message); });
  let next = 0;
  const rpc = (method: string, params?: unknown) => new Promise<any>((resolve) => { const id = ++next; pending.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });

  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const applied = await rpc('tools/call', { name: 'apply_to_job', arguments: { url: 'https://jobs.lever.co/acme/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b' } });
  assert.equal(applied.result.isError, undefined, applied.result.content?.[0]?.text);
  const id = applied.result.structuredContent.id as string;
  const got = await rpc('tools/call', { name: 'get_application', arguments: { id } });
  assert.match(got.result.content[0].text, new RegExp(`Application ${id}: received`));
  const listed = await rpc('tools/call', { name: 'list_applications', arguments: {} });
  assert.match(listed.result.content[0].text, new RegExp(id));
  assert.ok(!stderr.includes(token), 'the token never reaches the logs');
});

/**
 * JobPilot MCP server over stdio. An MCP client starts this process and talks to it on stdin/stdout.
 *
 *   JOBPILOT_URL=https://your-jobpilot JOBPILOT_TOKEN=jp_pat_… node --experimental-strip-types apps/mcp/src/main.ts
 *
 * Client setup (Claude Desktop, Claude Code, Cursor): docs/features/remote-apply.md §MCP. stdout carries only protocol
 * messages; diagnostics go to stderr and never include the token.
 */
import { createInterface } from 'node:readline';
import { JobPilotClient } from './jobpilot-client.ts';
import { McpServer } from './mcp-server.ts';

let client: JobPilotClient;
try {
  client = new JobPilotClient({ baseUrl: process.env.JOBPILOT_URL ?? 'http://127.0.0.1:3000', token: process.env.JOBPILOT_TOKEN ?? '' });
} catch (error) {
  process.stderr.write(`jobpilot-mcp: ${error instanceof Error ? error.message : 'invalid configuration'}\n`);
  process.exit(1);
}

const server = new McpServer(client);
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
// Requests are answered as they finish (a slow job search must not hold up a ping); MCP matches answers by id.
const inFlight = new Set<Promise<unknown>>();
lines.on('line', (line) => {
  if (!line.trim()) return;
  const work = server.handleLine(line)
    .then((answer) => { if (answer) process.stdout.write(answer + '\n'); })
    .catch(() => { process.stderr.write('jobpilot-mcp: failed to handle a message\n'); })
    .finally(() => inFlight.delete(work));
  inFlight.add(work);
});
lines.on('close', () => { void Promise.allSettled([...inFlight]).then(() => process.exit(0)); });
process.stderr.write(`jobpilot-mcp: ready (${new URL(process.env.JOBPILOT_URL ?? 'http://127.0.0.1:3000').origin})\n`);

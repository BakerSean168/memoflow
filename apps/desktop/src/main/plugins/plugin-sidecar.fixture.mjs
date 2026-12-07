#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

// Test-only MCP stdio fixture. Records its pid and the profile paths it was
// spawned with in the working directory so the spec can assert teardown and
// host-to-kernel directory handoff, then answers the minimal handshake set.
writeFileSync('sidecar.pid', String(process.pid));
writeFileSync(
  'sidecar.env.json',
  JSON.stringify({
    dataDir: process.env.MEMOFLOW_PLUGIN_DATA_DIR ?? null,
    assetsDir: process.env.MEMOFLOW_PLUGIN_ASSETS_DIR ?? null,
    sentinel: process.env.MEMOFLOW_FIXTURE_SENTINEL ?? null,
  }),
);

const reply = (id, result) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
const fail = (id, code, message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');

const tools = [
  {
    name: 'echo',
    description: 'Echo a value back',
    inputSchema: {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  {
    name: 'crash',
    description: 'Terminate the sidecar',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { destructiveHint: true },
  },
  {
    name: 'slow',
    description: 'Answer after a delay',
    inputSchema: {
      type: 'object',
      properties: { ms: { type: 'number' } },
      required: ['ms'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
];

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.method === 'initialize')
    return reply(message.id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'fixture-sidecar', version: '1.0.0' },
    });
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'ping') return reply(message.id, {});
  if (message.method === 'tools/list') return reply(message.id, { tools });
  if (message.method === 'tools/call') {
    const { name, arguments: input } = message.params ?? {};
    if (name === 'echo')
      return reply(message.id, {
        structuredContent: { echo: input?.value },
        content: [{ type: 'text', text: JSON.stringify({ echo: input?.value }) }],
      });
    if (name === 'crash') process.exit(1);
    if (name === 'slow') {
      setTimeout(
        () =>
          reply(message.id, {
            structuredContent: { delayed: input?.ms },
            content: [{ type: 'text', text: JSON.stringify({ delayed: input?.ms }) }],
          }),
        Number(input?.ms) || 0,
      );
      return;
    }
    return fail(message.id, -32601, 'unknown tool');
  }
  return fail(message.id, -32601, 'unknown method');
});

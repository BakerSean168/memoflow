// Exercise the MCP endpoint supplied by T3 to its own isolated ACP fixture.
import { registerHooks } from 'node:module';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
let server;
globalThis.captureServer = (request) => {
  server = request.mcpServers.find((s) => s.name === 't3-code');
};
globalThis.probeBusiness = async () => {
  const client = new Client(
    { name: 'memoflow-fixture', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  let step = 'connect';
  try {
    assert.ok(server?.command);
    const transport = new StdioClientTransport({
      command: server.command,
      args: server.args,
      env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
    });
    let confirmations = 0;
    client.setRequestHandler('elicitation/create', async () =>
      ++confirmations === 1 ? { action: 'decline' } : { action: 'accept', content: {} },
    );
    await client.connect(transport);
    step = 'list';
    const { tools } = await client.listTools();
    const direct = tools.some((t) => t.name === 'goal_create');
    assert.ok(direct || tools.some((t) => t.name === 'tool_call'));
    const call = async (name, args) => {
      step = name + ' ' + confirmations;
      const request = { name, arguments: args };
      const result = await client.callTool(
        direct ? request : { name: 'tool_call', arguments: request },
      );
      if (result.isError) step += ' ' + result.content[0]?.text?.slice(0, 150);
      return result;
    };
    const input = { idempotencyKey: 'probe', goal: { name: 'Original' } };
    assert.equal((await call('goal_create', input)).isError, true);
    const created = await call('goal_create', input);
    assert.ok(!created.isError);
    const { goalId, goalVersion } = created.structuredContent.result;
    const updated = await call('goal_update', {
      idempotencyKey: 'edit-probe',
      goalId,
      changes: { expectedVersion: goalVersion, name: 'Edited' },
    });
    assert.ok(!updated.isError);
    const read = await call('goal_get', { id: goalId });
    assert.equal(read.structuredContent.goal.name, 'Edited');
    assert.equal(confirmations, 3);
    step = 'passed';
  } finally {
    writeFileSync(process.env.MEMOFLOW_PROBE_RESULT, step);
    await client.close();
  }
};
registerHooks({
  load(url, ctx, next) {
    const loaded = next(url, ctx);
    if (!url.endsWith('/acp-mock-agent.ts')) return loaded;
    const source = Buffer.from(loaded.source)
      .toString()
      .replace('agent.handleCreateSession(() =>', 'agent.handleCreateSession((request) =>')
      .replace(
        'if (newSessionErrorData !== undefined)',
        'globalThis.captureServer(request); if (newSessionErrorData !== undefined)',
      )
      .replace(
        'if (emitV2Fidelity) {',
        'if (emitV2Fidelity) { yield* Effect.promise(globalThis.probeBusiness);',
      );
    return { ...loaded, source };
  },
});

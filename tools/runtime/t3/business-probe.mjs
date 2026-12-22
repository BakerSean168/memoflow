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
globalThis.probeBusiness = async (clientApi, run, sessionId) => {
  const interactive = process.env.MEMOFLOW_PROBE_UI === '1';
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
    client.setRequestHandler('elicitation/create', async ({ params }) => {
      confirmations++;
      if (interactive) {
        const title = params.message;
        const { outcome } = await run(
          clientApi.requestPermission({
            sessionId,
            title,
            subject: {
              type: 'tool_call',
              toolCall: { toolCallId: 'goal-' + confirmations, title, kind: 'edit' },
            },
            options: [
              { optionId: 'yes', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'no', name: 'Reject', kind: 'reject_once' },
            ],
          }),
        );
        return outcome.outcome === 'selected' && outcome.optionId === 'yes'
          ? { action: 'accept', content: {} }
          : { action: 'decline' };
      }
      return confirmations === 1 ? { action: 'decline' } : { action: 'accept', content: {} };
    });
    await client.connect(transport);
    step = 'list';
    const { tools } = await client.listTools();
    const visible = new Set(tools.map((tool) => tool.name));
    const discovered = new Set();
    const routed = visible.has('tool_call');
    async function discover(name) {
      if (visible.has(name) || discovered.has(name)) return;
      step = 'discover ' + name;
      assert.ok(visible.has('tool_search'));
      const result = await client.callTool({ name: 'tool_search', arguments: { query: name } });
      assert.ok(
        !result.isError && result.structuredContent.tools.some((tool) => tool.name === name),
      );
      discovered.add(name);
    }
    if (!interactive) {
      for (const name of JSON.parse(process.env.MEMOFLOW_PROBE_TOOLS)) await discover(name);
    }
    const call = async (name, args) => {
      await discover(name);
      step = name + ' ' + confirmations;
      const request = { name, arguments: args };
      const result = await client.callTool(
        visible.has(name) || !routed ? request : { name: 'tool_call', arguments: request },
      );
      if (result.isError) step += ' failed';
      return result;
    };
    const input = { idempotencyKey: 'probe', goal: { name: 'Original' } };
    assert.equal(
      (
        await call(
          'goal_create',
          interactive ? { idempotencyKey: 'deny', goal: { name: 'Rejected' } } : input,
        )
      ).isError,
      true,
    );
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
    if (!interactive) {
      const task = await call('task_plan_create', {
        idempotencyKey: 'probe-task',
        plan: {
          name: 'Read a book',
          importance: 'Moderate',
          schedule: {
            kind: 'OneTime',
            date: new Date().toISOString().slice(0, 10),
            timing: { kind: 'AllDay' },
          },
        },
      });
      assert.ok(!task.isError);
      const plan = await call('task_plan_get', { id: task.structuredContent.result.plan.id });
      assert.equal(plan.structuredContent.plan.name, 'Read a book');
      const range = { kind: 'Timed', start: 1800000000000, end: 1800003600000 };
      const event = await call('schedule_create', { name: 'Review', range });
      assert.ok(!event.isError);
      const schedules = await call('schedule_list', { startTime: range.start, endTime: range.end });
      assert.equal(schedules.structuredContent.items[0].id, event.structuredContent.id);
      const notes = await call('knowledge_search', { query: 'Isolated' });
      const { source } = notes.structuredContent.items[0];
      const note = await call('knowledge_get', { source });
      assert.equal(note.structuredContent.note.content, '# Fixture\n\nIsolated Markdown');
      const createdNote = await call('knowledge_note_create', {
        relativePath: 'Created.md',
        contentMarkdown: 'Verified on disk',
      });
      assert.equal(createdNote.structuredContent.created, true);
    }
    if (interactive) {
      step = 'question';
      const reply = await run(
        clientApi.elicit({
          sessionId,
          mode: 'form',
          message: 'Which goal did you edit?',
          requestedSchema: {
            type: 'object',
            required: ['goal'],
            properties: { goal: { type: 'string', enum: ['Original', 'Edited'] } },
          },
        }),
      );
      assert.equal(reply.action, 'accept');
      assert.equal(reply.content.goal, 'Edited');
    }
    // Optional, inert unless requested: record how the host exposes each supplied definition.
    // Directly visible tools appear in listTools(); business tools are hidden from outside
    // clients and must be discovered on demand through tool_search(), then invoked via tool_call.
    if (process.env.MEMOFLOW_PROBE_DISCOVERY) {
      const supplied = process.env.MEMOFLOW_PROBE_TOOLS
        ? JSON.parse(process.env.MEMOFLOW_PROBE_TOOLS)
        : [];
      writeFileSync(
        process.env.MEMOFLOW_PROBE_DISCOVERY,
        JSON.stringify(
          {
            supplied,
            visible: [...visible],
            discovered: [...discovered],
            directlyVisible: supplied.filter((name) => visible.has(name)),
            discovedOnDemand: supplied.filter((name) => !visible.has(name) && discovered.has(name)),
            missing: supplied.filter((name) => !visible.has(name) && !discovered.has(name)),
          },
          null,
          2,
        ),
      );
    }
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
        `if (emitV2Fidelity) {
          const run = Effect.runPromiseWith(yield* Effect.context());
          yield* Effect.promise(() => globalThis.probeBusiness(agent.client, run, requestedSessionId));`,
      );
    return { ...loaded, source };
  },
});

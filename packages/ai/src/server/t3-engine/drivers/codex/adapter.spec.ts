import { describe, expect, it } from 'vitest';
import { CodexProtocolAdapter, type CodexProtocolPort } from './adapter';
import type { NativeAgentEvent } from '../../native-events';

/**
 * Constructed (not recorded) protocol frames for the §5 dimensions the slice-1
 * corpus does not contain: approval allow/deny/cancel/session-scope and
 * ask-user single/multi-question mapping. Frames are hand-written here and
 * labelled as such; they prove normalization and decision wiring, not a real
 * provider round trip.
 */

class RecordingPort implements CodexProtocolPort {
  readonly responses: { id: string | number; value: unknown }[] = [];
  readonly rejections: (string | number)[] = [];
  respond(id: string | number, value: unknown) {
    this.responses.push({ id, value });
  }
  rejectRequest(id: string | number) {
    this.rejections.push(id);
  }
}

function boundAdapter() {
  const port = new RecordingPort();
  const adapter = new CodexProtocolAdapter(port);
  adapter.resetRun();
  adapter.bindThread('thread-1');
  adapter.bindTurn('turn-1');
  return { port, adapter };
}

function approvalFrame(
  method = 'item/commandExecution/requestApproval',
  id: string | number = 900,
): Parameters<CodexProtocolAdapter['handleRequest']>[0] {
  return {
    id,
    method,
    params: {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'item-1',
      command: 'pnpm test',
      reason: 'Run the suite',
      grantRoot: '/repo',
    },
  } as never;
}

describe('Codex protocol adapter approvals (D4)', () => {
  it('maps a command approval once and reports the resolution', () => {
    const { port, adapter } = boundAdapter();
    const events: NativeAgentEvent[] = [];
    adapter.handleRequest(approvalFrame(), (event) => events.push(event));
    expect(events).toHaveLength(1);
    const request = events[0]!;
    expect(request.type).toBe('request');
    if (request.type !== 'request' || request.request.type !== 'permission')
      throw new Error('expected permission request');
    expect(request.request.operation).toBe('command');
    expect(request.request.title).toBe('pnpm test');
    expect(request.request.scope).toBe('/repo');

    expect(
      adapter.respond(request.request.requestId, { type: 'permission', decision: 'approve_once' }),
    ).toBe(true);
    expect(port.responses).toEqual([{ id: 900, value: { decision: 'accept' } }]);

    adapter.handleNotification(
      'serverRequest/resolved',
      { threadId: 'thread-1', requestId: 900 },
      (event) => events.push(event),
    );
    expect(events.at(-1)).toEqual({
      type: 'request_resolved',
      requestId: request.request.requestId,
      resolution: 'answered',
    });
  });

  it('maps deny to a native decline and cancel to an unanswered resolution', () => {
    const { port, adapter } = boundAdapter();
    const events: NativeAgentEvent[] = [];
    adapter.handleRequest(approvalFrame('item/fileChange/requestApproval', 901), (event) =>
      events.push(event),
    );
    const request = events[0]!;
    if (request.type !== 'request' || request.request.type !== 'permission')
      throw new Error('expected permission request');
    expect(request.request.operation).toBe('edit');
    expect(
      adapter.respond(request.request.requestId, { type: 'permission', decision: 'decline' }),
    ).toBe(true);
    expect(port.responses).toEqual([{ id: 901, value: { decision: 'decline' } }]);

    adapter.handleNotification(
      'serverRequest/resolved',
      { threadId: 'thread-1', requestId: 901 },
      (event) => events.push(event),
    );
    expect(events.at(-1)).toEqual({
      type: 'request_resolved',
      requestId: request.request.requestId,
      resolution: 'answered',
    });
  });

  it('persists only session-scoped approvals and never invents a business grant', () => {
    const { port, adapter } = boundAdapter();
    const events: NativeAgentEvent[] = [];
    adapter.handleRequest(approvalFrame(), (event) => events.push(event));
    const first = events[0]!;
    if (first.type !== 'request' || first.request.type !== 'permission')
      throw new Error('expected permission request');
    expect(
      adapter.respond(first.request.requestId, {
        type: 'permission',
        decision: 'approve_always',
      }),
    ).toBe(true);
    expect(port.responses).toEqual([{ id: 900, value: { decision: 'acceptForSession' } }]);

    // A second command approval in the same native session is answered by the
    // allowance, not re-surfaced to the user.
    adapter.handleRequest(approvalFrame('item/commandExecution/requestApproval', 902), (event) =>
      events.push(event),
    );
    expect(events).toHaveLength(1);
    expect(port.responses.at(-1)).toEqual({ id: 902, value: { decision: 'acceptForSession' } });
  });

  it('reports a cancelled resolution when the turn ends without an answer', () => {
    const { adapter } = boundAdapter();
    const events: NativeAgentEvent[] = [];
    adapter.handleRequest(approvalFrame(undefined, 903), (event) => events.push(event));
    const request = events[0]!;
    if (request.type !== 'request') throw new Error('expected request');
    adapter.handleNotification(
      'serverRequest/resolved',
      { threadId: 'thread-1', requestId: 903 },
      (event) => events.push(event),
    );
    expect(events.at(-1)).toEqual({
      type: 'request_resolved',
      requestId: request.request.requestId,
      resolution: 'cancelled',
    });
  });

  it('rejects out-of-scope requests and late answers after cancellation', () => {
    const { port, adapter } = boundAdapter();
    const events: NativeAgentEvent[] = [];
    adapter.handleRequest(
      {
        ...approvalFrame(),
        params: { ...(approvalFrame().params as object), threadId: 'other' },
      } as never,
      (event) => events.push(event),
    );
    expect(port.rejections).toEqual([900]);
    expect(events).toHaveLength(0);

    const second = boundAdapter();
    second.adapter.handleRequest(approvalFrame(), (event) => events.push(event));
    const pending = events.at(-1)!;
    if (pending.type !== 'request') throw new Error('expected request');
    second.adapter.markCancelled();
    expect(
      second.adapter.respond(pending.request.requestId, {
        type: 'permission',
        decision: 'approve_once',
      }),
    ).toBe(false);
    expect(second.port.responses).toHaveLength(0);
  });
});

describe('Codex protocol adapter model options (D6)', () => {
  it('declares mid-turn model renegotiation unsupported: unknown config notifications are ignored', () => {
    const { adapter } = boundAdapter();
    const events: NativeAgentEvent[] = [];
    adapter.handleNotification(
      'turn/model/changed',
      { threadId: 'thread-1', turnId: 'turn-1', model: 'other' },
      (event) => events.push(event),
    );
    expect(events).toHaveLength(0);
    expect(adapter.diagnostics().ignoredEvents).toBe(1);
  });
});

describe('Codex protocol adapter user input (D5)', () => {
  it('maps multiple questions, options and free text without faking a tool approval', () => {
    const { port, adapter } = boundAdapter();
    const events: NativeAgentEvent[] = [];
    adapter.handleRequest(
      {
        id: 910,
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          questions: [
            {
              id: 'scope',
              question: 'Which scope?',
              options: [{ label: 'Workspace' }, { label: 'Repository' }],
            },
            { id: 'note', question: 'Anything else?', options: null },
          ],
        },
      } as never,
      (event) => events.push(event),
    );
    const request = events[0]!;
    if (request.type !== 'request' || request.request.type !== 'user_input')
      throw new Error('expected user input request');
    expect(request.request.questions).toEqual([
      { id: 'scope', prompt: 'Which scope?', options: ['Workspace', 'Repository'] },
      { id: 'note', prompt: 'Anything else?', options: [] },
    ]);
    // Codex advertises single-select options only; the request must not claim multi-select.
    expect(request.request.questions.some((question) => 'multiple' in question)).toBe(false);

    expect(
      adapter.respond(request.request.requestId, {
        type: 'user_input',
        answers: [
          { questionId: 'scope', values: ['Repository'] },
          { questionId: 'note', values: ['Because it is scoped'] },
        ],
      }),
    ).toBe(true);
    expect(port.responses).toEqual([
      {
        id: 910,
        value: {
          answers: {
            scope: { answers: ['Repository'] },
            note: { answers: ['Because it is scoped'] },
          },
        },
      },
    ]);
  });

  it('rejects incomplete or foreign answers instead of answering the permission', () => {
    const { port, adapter } = boundAdapter();
    const events: NativeAgentEvent[] = [];
    adapter.handleRequest(
      {
        id: 911,
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          questions: [{ id: 'q', question: 'Which?', options: [{ label: 'A' }] }],
        },
      } as never,
      (event) => events.push(event),
    );
    const request = events[0]!;
    if (request.type !== 'request' || request.request.type !== 'user_input')
      throw new Error('expected user input request');
    expect(
      adapter.respond(request.request.requestId, {
        type: 'user_input',
        answers: [{ questionId: 'foreign', values: ['A'] }],
      }),
    ).toBe(false);
    expect(port.responses).toHaveLength(0);
  });

  it('maps mcpServer/elicitation/request to permission and replies with elicitation action', () => {
    const { port, adapter } = boundAdapter();
    const events: NativeAgentEvent[] = [];
    adapter.handleRequest(
      {
        id: 912,
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          serverName: 'magpie-memory',
          mode: 'form',
          message: 'Allow magpie-memory to run recall?',
          requestedSchema: { type: 'object', properties: {}, required: [] },
          _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'recall' },
        },
      } as never,
      (event) => events.push(event),
    );
    const request = events[0];
    expect(request).toMatchObject({
      type: 'request',
      request: {
        type: 'permission',
        operation: 'other',
        title: 'Allow magpie-memory to run recall?',
        scope: 'mcp:magpie-memory:recall',
      },
    });
    if (request?.type !== 'request' || request.request.type !== 'permission')
      throw new Error('expected permission request');
    expect(
      adapter.respond(request.request.requestId, {
        type: 'permission',
        decision: 'approve_conversation',
      }),
    ).toBe(true);
    expect(port.responses).toEqual([
      {
        id: 912,
        value: { action: 'accept', content: {}, _meta: { persist: 'session' } },
      },
    ]);
  });

  it('surfaces failed mcpServer/startupStatus/updated as a failed mcp activity', () => {
    const { adapter } = boundAdapter();
    const events: NativeAgentEvent[] = [];
    adapter.handleNotification(
      'mcpServer/startupStatus/updated',
      { threadId: 'thread-1', name: 'magpie-memory', status: 'starting', error: null },
      (event) => events.push(event),
    );
    expect(events).toHaveLength(0);
    adapter.handleNotification(
      'mcpServer/startupStatus/updated',
      {
        threadId: 'thread-1',
        name: 'magpie-memory',
        status: 'failed',
        error: 'HTTP 401 unauthorized',
      },
      (event) => events.push(event),
    );
    expect(events).toEqual([
      {
        type: 'activity',
        toolCallId: 'mcp-startup:magpie-memory',
        label: 'mcp:magpie-memory',
        state: 'failed',
        kind: 'mcp_tool',
        phase: 'unknown',
        ordinal: 0,
      },
    ]);
  });
});

import { describe, expect, it } from 'vitest';
import type * as schema from '@agentclientprotocol/sdk';
import type { NativeAgentEvent } from '../native-events';
import { AcpTurnAdapter } from './adapter';

function collector() {
  const events: NativeAgentEvent[] = [];
  return { events, adapter: new AcpTurnAdapter((event) => events.push(event)) };
}

function permission(adapter: AcpTurnAdapter, options: schema.PermissionOption[]) {
  return adapter.requestPermission({
    sessionId: 's',
    toolCall: {
      toolCallId: 'call',
      title: 'write_file',
      kind: 'edit',
      locations: [{ path: '/tmp/a' }],
    },
    options,
  });
}

describe('ACP turn adapter', () => {
  it('keeps the legacy item lifecycle for text and tools', () => {
    const { events, adapter } = collector();
    adapter.beginTurn('s');
    adapter.sessionUpdate({
      sessionId: 's',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working.' } },
    });
    adapter.sessionUpdate({
      sessionId: 's',
      update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'read_file', kind: 'read' },
    });
    adapter.sessionUpdate({
      sessionId: 's',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' },
    });
    adapter.settle('completed');

    expect(events.map((event) => event.type)).toEqual([
      'item.started',
      'item.delta',
      'item.completed',
      'item.started',
      'activity',
      'activity',
      'item.completed',
      'completed',
    ]);
    expect(events[2]).toMatchObject({ type: 'item.completed', item: { text: 'Working.' } });
    expect(events.at(-1)).toEqual({ type: 'completed' });
  });

  it('drops thoughts and rejects updates from another session', () => {
    const { events, adapter } = collector();
    adapter.beginTurn('s');
    adapter.sessionUpdate({
      sessionId: 's',
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'secret' } },
    });
    adapter.sessionUpdate({
      sessionId: 'other',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'no' } },
    });
    expect(events).toEqual([]);
  });

  it('selects the advertised persistent option for approve_always', async () => {
    const { events, adapter } = collector();
    adapter.beginTurn('s');
    const pending = permission(adapter, [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
    ]);
    const request = events.find((event) => event.type === 'request');
    if (request?.type !== 'request') throw new Error('expected request');
    expect(
      adapter.respond(request.request.requestId, {
        type: 'permission',
        decision: 'approve_always',
      }),
    ).toBe(true);
    await expect(pending).resolves.toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-always' },
    });
  });

  it('settles pending requests and running tools on cancel', async () => {
    const { events, adapter } = collector();
    adapter.beginTurn('s');
    adapter.sessionUpdate({
      sessionId: 's',
      update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'read_file', kind: 'read' },
    });
    const pending = permission(adapter, [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    ]);
    adapter.cancel();
    await expect(pending).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    expect(events.some((event) => event.type === 'request_resolved')).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'cancelled' });
    expect(adapter.respond('unknown', { type: 'permission', decision: 'decline' })).toBe(false);
  });
});

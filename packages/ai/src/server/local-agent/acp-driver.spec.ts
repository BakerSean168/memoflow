import { expect, it } from 'vitest';
import { AcpDriver } from './acp-driver';
it('does not publish ACP thought chunks as public summaries', () => {
  const driver = new AcpDriver({} as never, '/tmp');
  const internal = driver as unknown as {
    sessionId: string;
    notification(value: unknown): void;
    queue: { append: (...args: unknown[]) => void };
  };
  internal.sessionId = 'mock-session-1';
  const seen: unknown[] = [];
  internal.queue.append = (...args) => {
    seen.push(args);
  };
  internal.notification({
    sessionId: 'mock-session-1',
    update: {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'weighing it' },
    },
  });
  expect(seen).toEqual([]);
  internal.notification({
    sessionId: 'mock-session-1',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after plan' } },
  });
  expect(seen).toEqual([['after plan', false]]);
});

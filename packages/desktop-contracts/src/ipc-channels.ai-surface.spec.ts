import { describe, expect, it } from 'vitest';
import { AIChannels, AIStreamChannels } from './ipc-channels';

describe('native T3 host channels', () => {
  it('exposes view control without workflow polling or usage queries', () => {
    expect(AIChannels.T3_VIEW).toBe('ai:t3:view');
    // Settings live in T3's native settings pages; no shell handoff channel remains.
    expect(AIStreamChannels).not.toHaveProperty('T3_SETTINGS');
    expect(AIChannels).not.toHaveProperty('RUNTIME_USAGE_GET');
    expect(AIChannels).not.toHaveProperty('RUNTIME_WORKFLOW_GET');
  });

  it('does not reintroduce legacy message-stream or AssistantFacade IPC channels', () => {
    const requestChannels = Object.values(AIChannels);
    const pushChannels = Object.values(AIStreamChannels);
    for (const legacy of [
      'ai:chat:message:stream:start',
      'ai:chat:message:stream:cancel',
      'ai:assistant:dispatch:start',
      'ai:assistant:dispatch:cancel',
      'ai:agent:run:start',
    ]) {
      expect(requestChannels).not.toContain(legacy);
    }
    for (const legacy of [
      'ai:chat:message:stream:chunk',
      'ai:chat:message:stream:done',
      'ai:chat:message:stream:error',
      'ai:assistant:dispatch:event',
      'ai:assistant:dispatch:done',
      'ai:assistant:dispatch:error',
    ]) {
      expect(pushChannels).not.toContain(legacy);
    }
  });
});

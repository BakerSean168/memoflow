import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AIChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import { ok } from '@memoflow/transport-contracts/result';
const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const handle = vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
    if (handlers.has(channel)) throw new Error(`second handler: ${channel}`);
    handlers.set(channel, handler);
  });
  const removeHandler = vi.fn((channel: string) => handlers.delete(channel));
  return { handlers, handle, removeHandler };
});

vi.mock('electron', () => ({
  ipcMain: { handle: mocks.handle, removeHandler: mocks.removeHandler },
}));
import { createAIElectronModule } from './index';

function createFakeInstance() {
  const knowledge = {
    queryKnowledge: vi.fn(async () => ok(null as never)),
    expandKnowledge: vi.fn(async () => ok(null as never)),
    reindexKnowledge: vi.fn(async () => ok(null as never)),
  };
  const evaluationOperations = {
    queryAnalytics: vi.fn(async () => ok(null as never)),
    getEvaluationOverview: vi.fn(async () => ok(null as never)),
  };
  const instance = {
    knowledge,
    evaluationOperations,
    start: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  };
  return { instance, ...instance };
}

function createFakeContext(): IElectronModuleContext {
  return {
    auth: { requireRequestContext: vi.fn().mockResolvedValue({ identityId: 'identity-1' }) },
  } as unknown as IElectronModuleContext;
}

describe('createAIElectronModule lifecycle', () => {
  let fake: ReturnType<typeof createFakeInstance>;
  let moduleDef: ReturnType<typeof createAIElectronModule>;

  beforeEach(() => {
    fake = createFakeInstance();
    moduleDef = createAIElectronModule({ instance: fake.instance });
  });

  afterEach(async () => {
    try {
      await moduleDef.destroy?.();
    } catch {
      /* tested separately */
    }
    mocks.handlers.clear();
    vi.clearAllMocks();
  });

  it('uses the authenticated Profile for knowledge and analytics requests', async () => {
    await moduleDef.register(createFakeContext());
    const request = { query: 'test' };
    const query = mocks.handlers.get(AIChannels.KNOWLEDGE_QUERY)!;
    const analytics = mocks.handlers.get(AIChannels.ANALYTICS_QUERY)!;
    expect(await query(undefined, request)).toMatchObject({ ok: true });
    expect(await analytics(undefined, request)).toMatchObject({ ok: true });
    for (const handler of [
      fake.knowledge.queryKnowledge,
      fake.evaluationOperations.queryAnalytics,
    ]) {
      expect(handler).toHaveBeenCalledExactlyOnceWith(request, { identityId: 'identity-1' });
    }
  });

  it('does not dispatch when the Profile has been locked', async () => {
    const ctx = createFakeContext();
    vi.mocked(ctx.auth.requireRequestContext).mockRejectedValueOnce(new Error('locked'));
    await moduleDef.register(ctx);
    const query = mocks.handlers.get(AIChannels.KNOWLEDGE_REINDEX)!;
    expect(await query(undefined, {})).toMatchObject({ ok: false });
    expect(fake.knowledge.reindexKnowledge).not.toHaveBeenCalled();
  });

  it('rolls back only its own handlers on a registration conflict', async () => {
    const foreign = vi.fn();
    mocks.handlers.set(AIChannels.KNOWLEDGE_EXPAND, foreign);
    await expect(moduleDef.register(createFakeContext())).rejects.toThrow('second handler');
    expect([...mocks.handlers.entries()]).toEqual([[AIChannels.KNOWLEDGE_EXPAND, foreign]]);
    expect(fake.start).not.toHaveBeenCalled();
    expect(fake.dispose).toHaveBeenCalledOnce();
  });

  it('is single-register and releases all channels for the next Profile', async () => {
    await moduleDef.register(createFakeContext());
    const channels = [...mocks.handlers.keys()];
    await expect(moduleDef.register(createFakeContext())).rejects.toThrow(/only register once/);
    await moduleDef.destroy?.();
    await moduleDef.destroy?.();
    expect(mocks.handlers.size).toBe(0);
    expect(fake.dispose).toHaveBeenCalledOnce();
    const next = createAIElectronModule({ instance: createFakeInstance().instance });
    await next.register(createFakeContext());
    expect([...mocks.handlers.keys()]).toEqual(channels);
    await next.destroy?.();
  });

  it('removes only channels owned by this module on destroy', async () => {
    const foreignLegacyChannel = 'ai:agent:run:start';
    mocks.handlers.set(foreignLegacyChannel, vi.fn());
    await moduleDef.register(createFakeContext());
    await moduleDef.destroy?.();
    expect(mocks.handlers.get(foreignLegacyChannel)).toBeDefined();
  });

  it('rolls back installed handlers and disposes when start fails', async () => {
    fake.start.mockRejectedValueOnce(new Error('start failed'));
    await expect(moduleDef.register(createFakeContext())).rejects.toThrow('start failed');
    expect(mocks.handlers.size).toBe(0);
    expect(fake.dispose).toHaveBeenCalledTimes(1);
    await expect(moduleDef.register(createFakeContext())).rejects.toThrow(/only register once/);
  });
});

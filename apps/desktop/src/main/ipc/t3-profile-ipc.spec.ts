import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { AIChannels, AIStreamChannels } from '@memoflow/desktop-contracts';
import { registerT3ProfileIpc } from './t3-profile-ipc';
import type { T3ProfileConnection } from '../runtime/t3-profile';

type IpcResult = { ok: boolean; data?: unknown; error?: unknown; code?: string };
type IpcHandler = (event: IpcMainInvokeEvent, raw: unknown) => Promise<IpcResult>;

function handlerFor(channel: string): IpcHandler {
  const call = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === channel);
  if (!call) throw new Error(`missing IPC handler: ${channel}`);
  return call[1] as IpcHandler;
}

function fixture() {
  const mainFrame = { send: vi.fn() };
  const sender = { mainFrame, once: vi.fn(), off: vi.fn() };
  const event = { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
  const owner = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow;
  const wireProjection = vi.fn(async (_id?: string) => ({ threads: [] }));
  const dispatch = vi.fn(async (_command: unknown): Promise<unknown> => ({ dispatched: true }));
  const ensureScratch = vi.fn(async () => ({ projectId: 'scratch-project' }));
  const subscribeProjection = vi.fn<T3ProfileConnection['subscribeProjection']>(
    (_, __, signal) =>
      new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
  );
  const setupProvider = vi.fn<T3ProfileConnection['setupProvider']>();
  const subscribeSetup = vi.fn<T3ProfileConnection['subscribeSetup']>(
    (_, __, signal) =>
      new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
  );
  const connection = {
    subscribeSetup,
    setupProvider,
    wireProjection,
    dispatch,
    ensureScratch,
    subscribeProjection,
  } as unknown as T3ProfileConnection;
  const profiles = {
    getActiveProfileId: () => 'p_A',
    getProfileGeneration: vi.fn(() => 1),
    openT3Session: vi.fn(async () => connection),
  };
  vi.mocked(ipcMain.handle).mockClear();
  registerT3ProfileIpc(profiles, () => owner);
  const projectionCall = handlerFor(AIChannels.T3_PROJECTION);
  expect(projectionCall).toBeTypeOf('function');
  return {
    mainFrame,
    subscribeSetup,
    setupProvider,
    subscribeProjection,
    handler: projectionCall,
    profiles,
    event,
    wireProjection,
    dispatch,
    ensureScratch,
  };
}

const commands = {
  create: {
    type: 'thread.create',
    commandId: 'cmd-create',
    threadId: 'thread-1',
    projectId: 'project-1',
    title: 'IPC command test',
    modelSelection: { instanceId: 'instance-1', model: 'default' },
    runtimeMode: 'approval-required',
    interactionMode: 'default',
    branch: null,
    worktreePath: null,
    createdBy: 'user',
    creationSource: 'web',
  },
  message: {
    type: 'message.dispatch',
    commandId: 'cmd-message',
    threadId: 'thread-1',
    messageId: 'msg-1',
    text: 'hello',
    attachments: [],
    createdBy: 'user',
    creationSource: 'web',
    dispatchMode: { type: 'start_immediately' },
  },
  interrupt: {
    type: 'run.interrupt',
    commandId: 'cmd-interrupt',
    threadId: 'thread-1',
    runId: 'run-1',
  },
};

describe('T3 Profile projection IPC', () => {
  it('rejects subframes, other Profiles and additional command fields before launching a server', async () => {
    const { handler, event, profiles } = fixture();
    const request = { profileId: 'p_A' };
    expect((await handler({ ...event, senderFrame: null }, request)).ok).toBe(false);
    expect((await handler(event, { profileId: 'p_B' })).ok).toBe(false);
    expect((await handler(event, { ...request, command: 'other' })).ok).toBe(false);
    expect(profiles.openT3Session).not.toHaveBeenCalled();
  });

  it('returns wire data only while the requesting window owns the same Profile generation', async () => {
    const { handler, profiles, event, wireProjection } = fixture();
    expect(await handler(event, { profileId: 'p_A' })).toMatchObject({
      ok: true,
      data: { threads: [] },
    });
    wireProjection.mockImplementationOnce(async () => {
      profiles.getProfileGeneration.mockReturnValue(2);
      return { threads: [] };
    });
    expect((await handler(event, { profileId: 'p_A', threadId: 'thread' })).ok).toBe(false);
    expect(wireProjection).toHaveBeenCalledWith('thread');
  });
});

describe('T3 Profile command IPC', () => {
  it.each(['create', 'message', 'interrupt'] as const)(
    'dispatches the whitelisted %s command',
    async (key) => {
      const { event, dispatch, profiles } = fixture();
      const command = commands[key];
      const result = await handlerFor(AIChannels.T3_COMMAND)(event, {
        profileId: 'p_A',
        command,
      });
      expect(result.ok).toBe(true);
      expect(profiles.openT3Session).toHaveBeenCalledWith('p_A');
      expect(dispatch).toHaveBeenCalledWith(command);
    },
  );

  it('rejects non-whitelisted commands without dispatching them', async () => {
    const { event, dispatch, profiles } = fixture();
    const command = { type: 'project.delete', commandId: 'cmd-delete', projectId: 'project-1' };
    const result = await handlerFor(AIChannels.T3_COMMAND)(event, {
      profileId: 'p_A',
      command,
    });
    expect(result.ok).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(profiles.openT3Session).not.toHaveBeenCalled();
  });

  it('suppresses the dispatched result once the active Profile generation changes', async () => {
    const { event, dispatch, profiles } = fixture();
    const dispatched = { threadId: 'thread-1', status: 'started' };
    dispatch.mockImplementationOnce(async () => {
      profiles.getProfileGeneration.mockReturnValue(2);
      return dispatched;
    });
    const result = await handlerFor(AIChannels.T3_COMMAND)(event, {
      profileId: 'p_A',
      command: commands.create,
    });
    expect(result.ok).toBe(false);
    expect(result.data).not.toEqual(dispatched);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('does not leak upstream dispatch errors', async () => {
    const { event, dispatch } = fixture();
    dispatch.mockRejectedValueOnce(new Error('T3_COMMAND_SECRET_TOKEN abc123'));
    const result = await handlerFor(AIChannels.T3_COMMAND)(event, {
      profileId: 'p_A',
      command: commands.message,
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('T3_COMMAND_SECRET_TOKEN');
  });
});

describe('T3 Profile scratch IPC', () => {
  it('creates a scratch project for the active Profile', async () => {
    const { event, ensureScratch, profiles } = fixture();
    const result = await handlerFor(AIChannels.T3_SCRATCH)(event, { profileId: 'p_A' });
    expect(result.ok).toBe(true);
    expect(profiles.openT3Session).toHaveBeenCalledWith('p_A');
    expect(ensureScratch).toHaveBeenCalledOnce();
  });

  it('suppresses the scratch result once the active Profile generation changes', async () => {
    const { event, ensureScratch, profiles } = fixture();
    const scratch = { projectId: 'scratch-project' };
    ensureScratch.mockImplementationOnce(async () => {
      profiles.getProfileGeneration.mockReturnValue(2);
      return scratch;
    });
    const result = await handlerFor(AIChannels.T3_SCRATCH)(event, { profileId: 'p_A' });
    expect(result.ok).toBe(false);
    expect(result.data).not.toEqual(scratch);
    expect(ensureScratch).toHaveBeenCalledOnce();
  });

  it('does not leak upstream scratch errors', async () => {
    const { event, ensureScratch } = fixture();
    ensureScratch.mockRejectedValueOnce(new Error('T3_SCRATCH_SECRET_TOKEN abc123'));
    const result = await handlerFor(AIChannels.T3_SCRATCH)(event, { profileId: 'p_A' });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('T3_SCRATCH_SECRET');
  });
});

it('stops pushing snapshots after a profile change and aborts the subscription', async () => {
  const { event, profiles, mainFrame, subscribeProjection } = fixture();
  const input = { profileId: 'p_A', streamId: 'view-1' };
  expect((await handlerFor(AIChannels.T3_SUBSCRIBE)(event, input)).ok).toBe(true);
  const [, receive, signal] = subscribeProjection.mock.calls[0]!;
  receive({ threads: [] });
  expect(mainFrame.send).toHaveBeenCalledWith(AIStreamChannels.T3_UPDATE, {
    ...input,
    data: { threads: [] },
  });
  profiles.getProfileGeneration.mockReturnValue(2);
  receive({ threads: ['old'] });
  expect(signal.aborted).toBe(true);
  expect(mainFrame.send).toHaveBeenCalledOnce();
});

it('rejects secret or config fields before opening a provider session', async () => {
  const { event, profiles } = fixture();
  for (const extra of [
    { token: 'test' },
    { config: { commandPath: 'ignored' } },
    { environment: [] },
  ]) {
    expect(
      (
        await handlerFor(AIChannels.T3_SETUP)(event, {
          profileId: 'p_A',
          setup: { operation: 'login', instanceId: 'test', ...extra },
        })
      ).ok,
    ).toBe(false);
  }
  expect(profiles.openT3Session).not.toHaveBeenCalled();
});
it('does not return provider login state to another generation', async () => {
  const { event, profiles, setupProvider } = fixture();
  setupProvider.mockImplementationOnce(async () => {
    profiles.getProfileGeneration.mockReturnValue(2);
    return { userCode: 'private' };
  });
  const result = await handlerFor(AIChannels.T3_SETUP)(event, {
    profileId: 'p_A',
    setup: { operation: 'login', instanceId: 'test' },
  });
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).not.toContain('private');
  expect(setupProvider).toHaveBeenCalledOnce();
});
it('rejects impersonation and workspace launch fields before dispatch', async () => {
  const { event, profiles } = fixture();
  for (const command of [
    { ...commands.message, linkedSender: {} },
    { ...commands.create, creationSource: 'server' },
    { ...commands.message, dispatchMode: { type: 'defer_start' } },
    { ...commands.interrupt, createdBy: 'system' },
  ]) {
    expect((await handlerFor(AIChannels.T3_COMMAND)(event, { profileId: 'p_A', command })).ok).toBe(
      false,
    );
  }
  expect(profiles.openT3Session).not.toHaveBeenCalled();
});

it.each(['auth', 'install'])(
  'isolates the %s stream and rejects ambiguous subscriptions',
  async (kind) => {
    const { event, profiles, mainFrame, subscribeSetup } = fixture();
    const input = {
      profileId: 'p_A',
      streamId: 'state',
      setupStream: { kind, instanceId: 'test' },
    };
    const handler = handlerFor(AIChannels.T3_SUBSCRIBE);
    expect((await handler(event, { ...input, threadId: 'thread' })).ok).toBe(false);
    expect((await handler(event, input)).ok).toBe(true);
    const [request, receive, signal] = subscribeSetup.mock.calls[0]!;
    expect(request).toEqual(input.setupStream);
    receive({ phase: 'waiting' });
    profiles.getProfileGeneration.mockReturnValue(2);
    receive({ phase: 'succeeded' });
    expect(mainFrame.send).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(true);
  },
);

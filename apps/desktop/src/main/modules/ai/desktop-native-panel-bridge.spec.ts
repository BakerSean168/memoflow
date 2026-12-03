import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AIChannels } from '@memoflow/desktop-contracts';
import type { LocalToolContext } from '@memoflow/ai';

const electronMock = vi.hoisted(() => ({
  handle: vi.fn(),
  removeHandler: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: electronMock.handle,
    removeHandler: electronMock.removeHandler,
  },
}));

import { DesktopNativePanelBridge } from './desktop-native-panel-bridge';

describe('DesktopNativePanelBridge', () => {
  beforeEach(() => {
    electronMock.handle.mockReset();
    electronMock.removeHandler.mockReset();
  });

  function createMockContext(signal?: AbortSignal): LocalToolContext {
    return {
      identityId: 'id-1',
      connectionId: 'conn-1',
      conversationId: 'conv-1',
      runId: 'run-1',
      requestId: 'req-1',
      traceId: 'trace-1',
      source: 'test',
      startedAt: Date.now(),
      deadlineAt: Date.now() + 30000,
      signal: signal ?? new AbortController().signal,
      grantSignal: signal ?? new AbortController().signal,
      writeScopes: ['goals:write'],
      authorize: vi.fn(async () => {}),
      track: vi.fn(async (work) => work()),
    };
  }

  it('sends command to window webContents and resolves when response arrives', async () => {
    let capturedRequest: any = null;

    const mockWindow = {
      isDestroyed: () => false,
      webContents: {
        on: vi.fn(),
        removeListener: vi.fn(),
        isDestroyed: () => false,
        send: vi.fn((channel, req) => {
          if (channel === AIChannels.LOCAL_AGENT_PANEL_COMMAND) {
            capturedRequest = req;
            const call = electronMock.handle.mock.calls.find(
              ([c]) => c === AIChannels.LOCAL_AGENT_PANEL_RESPONSE,
            );
            if (call) {
              const handler = call[1];
              setTimeout(() => {
                handler(
                  { sender: mockWindow.webContents },
                  {
                    requestId: req.requestId,
                    ok: true,
                    snapshot: {
                      panelSurface: 'business',
                      activeModule: 'goal',
                      activeTabRoute: '/goals',
                      formOpen: true,
                      mode: 'create',
                      goalId: null,
                      revision: 1,
                      dirty: false,
                      busy: false,
                      error: null,
                      isControlled: true,
                      controlledByMe: true,
                      allowedActions: ['patch', 'submit', 'release'],
                    },
                  },
                );
              }, 10);
            }
          }
        }),
      },
    };

    const bridge = new DesktopNativePanelBridge({
      getMainWindow: () => mockWindow as any,
      isActive: () => true,
    });

    const context = createMockContext();
    const result = await bridge.executeCommand(context, { action: 'snapshot' });

    expect(result.ok).toBe(true);
    expect(result.snapshot?.formOpen).toBe(true);
    expect(capturedRequest.command.action).toBe('snapshot');
    expect(capturedRequest.runId).toBe('run-1');
  });

  it('rebinds the single response channel on Profile switch, rejects stale requests and sender spoofing', async () => {
    const handlers = new Map<string, (event: any, payload: any) => any>();
    electronMock.handle.mockImplementation((channel, handler) => {
      if (handlers.has(channel)) throw new Error('Duplicate IPC handler');
      handlers.set(channel, handler);
    });
    electronMock.removeHandler.mockImplementation((channel) => handlers.delete(channel));

    const firstWindow = {
      isDestroyed: () => false,
      webContents: {
        on: vi.fn(),
        removeListener: vi.fn(),
        send: vi.fn(),
        isDestroyed: () => false,
      },
    };
    const first = new DesktopNativePanelBridge({
      getMainWindow: () => firstWindow as any,
      isActive: () => true,
      commandTimeoutMs: 1000,
    });
    const firstPending = first.executeCommand(createMockContext(), { action: 'snapshot' });
    const secondWindow = {
      isDestroyed: () => false,
      webContents: {
        on: vi.fn(),
        removeListener: vi.fn(),
        send: vi.fn(),
        isDestroyed: () => false,
      },
    };
    const second = new DesktopNativePanelBridge({
      getMainWindow: () => secondWindow as any,
      isActive: () => true,
      commandTimeoutMs: 1000,
    });
    await expect(firstPending).rejects.toThrow('disposed');
    await expect(first.executeCommand(createMockContext(), { action: 'snapshot' })).rejects.toThrow(
      'inactive',
    );
    const secondPending = second.executeCommand(createMockContext(), { action: 'snapshot' });
    const request = secondWindow.webContents.send.mock.calls[0][1];
    const handler = handlers.get(AIChannels.LOCAL_AGENT_PANEL_RESPONSE)!;
    expect(
      handler({ sender: firstWindow.webContents }, { requestId: request.requestId, ok: true }),
    ).toEqual({ ok: false });
    expect(
      handler({ sender: secondWindow.webContents }, { requestId: request.requestId, ok: true }),
    ).toEqual({ ok: true });
    await expect(secondPending).resolves.toMatchObject({ ok: true, requestId: request.requestId });
    second.dispose();
    expect(handlers.has(AIChannels.LOCAL_AGENT_PANEL_RESPONSE)).toBe(false);
  });

  it('binds reattachment to Profile generation, renderer, connection and conversation, independently of run', async () => {
    let window = {
      isDestroyed: () => false,
      webContents: Object.assign(new EventEmitter(), { send: vi.fn(), isDestroyed: () => false }),
    };
    let bridge = new DesktopNativePanelBridge({
      getMainWindow: () => window as any,
      isActive: () => true,
    });
    const context = createMockContext();
    async function send(cx = context) {
      const pending = bridge.executeCommand(cx, { action: 'open' });
      const request = window.webContents.send.mock.calls.at(-1)![1];
      electronMock.handle.mock.calls.at(-1)![1](
        { sender: window.webContents },
        { requestId: request.requestId, ok: true },
      );
      await pending;
      return request;
    }
    try {
      const first = await send();
      expect(first.sessionBinding).toBeTruthy();
      const nextRun = await send({
        ...context,
        runId: 'second',
        grantSignal: new AbortController().signal,
      });
      expect(nextRun.sessionBinding).toBe(first.sessionBinding);
      await bridge.releaseAllForRun(context.conversationId, 'second');
      expect(window.webContents.send.mock.calls.at(-1)![1]).toMatchObject({
        sessionBinding: first.sessionBinding,
        command: { action: 'release' },
        runId: 'second',
      });
      for (const changed of [
        { connectionId: 'foreign-connection' },
        { conversationId: 'foreign-chat' },
        { identityId: 'foreign-identity' },
      ])
        expect((await send({ ...context, ...changed })).sessionBinding).not.toBe(
          first.sessionBinding,
        );
      window.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      expect(
        (await send({ ...context, grantSignal: new AbortController().signal })).sessionBinding,
      ).not.toBe(first.sessionBinding);
      window = {
        isDestroyed: () => false,
        webContents: Object.assign(new EventEmitter(), { send: vi.fn(), isDestroyed: () => false }),
      };
      expect(
        (await send({ ...context, grantSignal: new AbortController().signal })).sessionBinding,
      ).not.toBe(first.sessionBinding);
      bridge.dispose();
      bridge = new DesktopNativePanelBridge({
        getMainWindow: () => window as any,
        isActive: () => true,
      });
      expect((await send()).sessionBinding).not.toBe(first.sessionBinding);
    } finally {
      bridge.dispose();
    }
  });

  it('rejects when active check fails', async () => {
    const bridge = new DesktopNativePanelBridge({
      getMainWindow: () => ({}) as any,
      isActive: () => false,
    });

    const context = createMockContext();
    await expect(bridge.executeCommand(context, { action: 'snapshot' })).rejects.toThrow(
      'Active profile is locked, switched, or inactive',
    );
  });

  it('rejects when window is not available', async () => {
    const bridge = new DesktopNativePanelBridge({
      getMainWindow: () => null,
      isActive: () => true,
    });

    const context = createMockContext();
    await expect(bridge.executeCommand(context, { action: 'snapshot' })).rejects.toThrow(
      'No active window available',
    );
  });

  it('rejects an already-aborted run before sending any panel command', async () => {
    const controller = new AbortController();
    controller.abort();
    const webContents = {
      on: vi.fn(),
      removeListener: vi.fn(),
      send: vi.fn(),
      isDestroyed: () => false,
    };
    const bridge = new DesktopNativePanelBridge({
      getMainWindow: () => ({ isDestroyed: () => false, webContents }) as any,
      isActive: () => true,
      commandTimeoutMs: 20,
    });
    try {
      await expect(
        bridge.executeCommand(createMockContext(controller.signal), { action: 'open' }),
      ).rejects.toThrow('aborted');
      expect(webContents.send).not.toHaveBeenCalled();
    } finally {
      bridge.dispose();
    }
  });

  it('removes a settled request abort listener instead of retaining stale callbacks', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const webContents = {
      on: vi.fn(),
      removeListener: vi.fn(),
      send: vi.fn(),
      isDestroyed: () => false,
    };
    const bridge = new DesktopNativePanelBridge({
      getMainWindow: () => ({ isDestroyed: () => false, webContents }) as any,
      isActive: () => true,
    });
    try {
      const pending = bridge.executeCommand(createMockContext(controller.signal), {
        action: 'snapshot',
      });
      const request = webContents.send.mock.calls[0][1];
      const handler = electronMock.handle.mock.calls.at(-1)![1];
      expect(handler({ sender: webContents }, { requestId: request.requestId, ok: true })).toEqual({
        ok: true,
      });
      await expect(pending).resolves.toMatchObject({ ok: true });
      expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    } finally {
      bridge.dispose();
    }
  });

  it.each(['destroyed', 'render-process-gone', 'did-start-navigation'])(
    'rejects pending commands on %s and removes window event listeners',
    async (event) => {
      const webContents = Object.assign(new EventEmitter(), {
        send: vi.fn(),
        isDestroyed: () => false,
      });
      const window = { isDestroyed: () => false, webContents };
      const bridge = new DesktopNativePanelBridge({
        getMainWindow: () => window as any,
        isActive: () => true,
        commandTimeoutMs: 25,
      });
      try {
        const pending = bridge.executeCommand(createMockContext(), { action: 'open' });
        webContents.emit(event, { isMainFrame: true, isSameDocument: false });
        await expect(pending).rejects.toThrow(/renderer|window/i);
        expect(webContents.listenerCount(event)).toBe(1);
        bridge.dispose();
        expect(webContents.eventNames()).toEqual([]);
      } finally {
        bridge.dispose();
      }
    },
  );

  it('keeps a panel request alive for in-page navigation and iframe navigation', async () => {
    const webContents = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      isDestroyed: () => false,
    });
    const window = { isDestroyed: () => false, webContents };
    const bridge = new DesktopNativePanelBridge({
      getMainWindow: () => window as any,
      isActive: () => true,
    });
    try {
      const pending = bridge.executeCommand(createMockContext(), { action: 'open' });
      const request = webContents.send.mock.calls[0][1];
      webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
      webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
      electronMock.handle.mock.calls.at(-1)![1](
        { sender: webContents },
        { requestId: request.requestId, ok: true },
      );
      await expect(pending).resolves.toMatchObject({ ok: true });
      bridge.dispose();
      expect(webContents.eventNames()).toEqual([]);
    } finally {
      bridge.dispose();
    }
  });

  it('rejects a previous run after a full renderer reload even when no request was pending', async () => {
    const webContents = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      isDestroyed: () => false,
    });
    const window = { isDestroyed: () => false, webContents };
    const bridge = new DesktopNativePanelBridge({
      getMainWindow: () => window as any,
      isActive: () => true,
      commandTimeoutMs: 20,
    });
    try {
      const context = createMockContext();
      const initial = bridge.executeCommand(context, { action: 'snapshot' });
      const first = webContents.send.mock.calls[0][1];
      electronMock.handle.mock.calls.at(-1)![1](
        { sender: webContents },
        { requestId: first.requestId, ok: true },
      );
      await initial;
      webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      webContents.send.mockClear();
      await bridge.releaseAllForRun(context.conversationId, context.runId);
      expect(webContents.send).not.toHaveBeenCalled();
      const nextHttpRequest = { ...context, signal: new AbortController().signal };
      await expect(bridge.executeCommand(nextHttpRequest, { action: 'open' })).rejects.toThrow(
        'closed renderer',
      );
      expect(webContents.send).not.toHaveBeenCalled();
    } finally {
      bridge.dispose();
    }
  });

  it('rejects when aborted', async () => {
    const controller = new AbortController();
    const mockWindow = {
      isDestroyed: () => false,
      webContents: {
        on: vi.fn(),
        removeListener: vi.fn(),
        send: vi.fn(),
        isDestroyed: () => false,
      },
    };

    const bridge = new DesktopNativePanelBridge({
      getMainWindow: () => mockWindow as any,
      isActive: () => true,
      commandTimeoutMs: 5000,
    });

    const context = createMockContext(controller.signal);
    const promise = bridge.executeCommand(context, { action: 'snapshot' });
    controller.abort();

    await expect(promise).rejects.toThrow('Panel command was aborted');
  });

  // Regression for #776: a Profile switch destroys the outgoing main window,
  // then the next Profile's composeAI constructs a bridge. Disposing the old
  // bridge must not dereference the destroyed window/webContents, otherwise
  // composition aborts with Electron's "Object has been destroyed".
  it('composes the next bridge after the observed window was destroyed (#776)', () => {
    const window: any = new EventEmitter();
    const contents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send: vi.fn(),
    });
    window.isDestroyed = () => false;
    window.webContents = contents;

    const previous = new DesktopNativePanelBridge({
      getMainWindow: () => window,
      isActive: () => true,
    });
    // Same call executeCommand() makes when a panel command observes the window.
    (previous as unknown as { observeWindow(w: unknown): void }).observeWindow(window);

    window.isDestroyed = () => true;
    Object.defineProperty(window, 'webContents', {
      configurable: true,
      get() {
        throw new TypeError('Object has been destroyed');
      },
    });

    expect(
      () =>
        new DesktopNativePanelBridge({
          getMainWindow: () => null,
          isActive: () => false,
        }),
    ).not.toThrow();
  });

  it('releases the active bridge even when listener removal throws (#776)', () => {
    const window: any = new EventEmitter();
    const contents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send: vi.fn(),
      removeListener: vi.fn(() => {
        throw new TypeError('Object has been destroyed');
      }),
    });
    window.isDestroyed = () => false;
    window.webContents = contents;

    const previous = new DesktopNativePanelBridge({
      getMainWindow: () => window,
      isActive: () => true,
    });
    (previous as unknown as { observeWindow(w: unknown): void }).observeWindow(window);

    expect(
      () =>
        new DesktopNativePanelBridge({
          getMainWindow: () => null,
          isActive: () => false,
        }),
    ).not.toThrow();
    // If activeBridge had been left pointing at the poisoned instance, this
    // second construction would retry the failing dispose and throw again.
    expect(
      () =>
        new DesktopNativePanelBridge({
          getMainWindow: () => null,
          isActive: () => false,
        }),
    ).not.toThrow();
  });
  it('isolates external request editors without chat/run IDs and sends bound external submit', async () => {
    const webContents = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      isDestroyed: () => false,
    });
    const window = { isDestroyed: () => false, webContents };
    const bridge = new DesktopNativePanelBridge({
      getMainWindow: () => window as any,
      isActive: () => true,
    });
    const first = {
      ...createMockContext(),
      origin: 'client' as const,
      conversationId: '',
      runId: '',
    };
    const second = { ...first, requestId: 'other-request' };
    async function send(context: LocalToolContext) {
      const pending = bridge.executeCommand(context, { action: 'open', mode: 'create' });
      const request = webContents.send.mock.calls.at(-1)![1];
      electronMock.handle.mock.calls.at(-1)![1](
        { sender: webContents },
        { requestId: request.requestId, ok: true },
      );
      await pending;
      return request;
    }
    try {
      const a = await send(first);
      const b = await send(second);
      expect(a).toMatchObject({ clientId: first.connectionId, sessionBinding: expect.any(String) });
      expect(a).not.toHaveProperty('conversationId');
      expect(a).not.toHaveProperty('runId');
      expect(a.sessionBinding).not.toBe(b.sessionBinding);
      await bridge.releaseForContext(first);
      expect(webContents.send.mock.calls.at(-1)![1]).toMatchObject({
        clientId: first.connectionId,
        sessionBinding: a.sessionBinding,
        command: { action: 'release' },
      });
      await bridge.releaseForContext(second);
      expect(webContents.send.mock.calls.at(-1)![1]).toMatchObject({
        sessionBinding: b.sessionBinding,
        command: { action: 'release' },
      });
      const pending = bridge.executeCommand(first, { action: 'submit', expectedRevision: 2 });
      const request = webContents.send.mock.calls.at(-1)![1];
      expect(request).toMatchObject({
        clientId: first.connectionId,
        sessionBinding: expect.any(String),
        command: { action: 'submit', expectedRevision: 2 },
      });
      electronMock.handle.mock.calls.at(-1)![1](
        { sender: webContents },
        { requestId: request.requestId, ok: true },
      );
      await expect(pending).resolves.toMatchObject({ ok: true });
    } finally {
      bridge.dispose();
    }
  });
});

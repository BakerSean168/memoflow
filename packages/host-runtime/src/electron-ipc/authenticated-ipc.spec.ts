import { describe, expect, it, vi } from 'vitest';
import type { IElectronModuleContext } from '@memoflow/desktop-contracts';
import { createAuthenticatedIpcWrapper } from './authenticated-ipc';
import { createIpcChannelRegistry, registerValidatedIpcChannel } from './validated-channel';
import { ElectronAuthResolutionError } from '@memoflow/desktop-contracts';
import { ResultErrorException } from '@memoflow/transport-contracts/result';
import type { ExecutionContext } from '@memoflow/transport-contracts';

function executionContext(identityId: string): ExecutionContext {
  return {
    requestId: 'req-ipc-test',
    traceId: 'req-ipc-test',
    startedAt: 1_700_000_000_000,
    source: 'ipc',
    identityId,
    deviceId: 'desktop-app',
  };
}

function createContext(overrides?: {
  requireRequestContext?: () => Promise<ExecutionContext>;
}): IElectronModuleContext {
  return {
    db: {} as IElectronModuleContext['db'],
    auth: {
      requireRequestContext:
        overrides?.requireRequestContext ??
        vi.fn().mockResolvedValue(executionContext('IdentityId_test')),
    },
  } as IElectronModuleContext;
}

describe('createAuthenticatedIpcWrapper', () => {
  it('maps explicit auth resolution errors to auth result codes', async () => {
    const ctx = createContext({
      requireRequestContext: vi
        .fn()
        .mockRejectedValue(new ElectronAuthResolutionError('AUTH_REQUIRED')),
    });

    const withAuthenticatedValue = createAuthenticatedIpcWrapper();
    const result = await withAuthenticatedValue(ctx, async () => ({ id: 'ignored' }));

    expect(result).toEqual({
      ok: false,
      error: { code: 'AUTH_REQUIRED', message: 'Authentication required' },
    });
  });

  it('treats generic exceptions as internal errors by default', async () => {
    const ctx = createContext();
    const withAuthenticatedValue = createAuthenticatedIpcWrapper();

    const result = await withAuthenticatedValue(ctx, async () => {
      throw new Error('repository boot failure');
    });

    expect(result).toEqual({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'Internal IPC error' },
    });
  });

  it('preserves structured result errors thrown by handlers', async () => {
    const ctx = createContext();
    const withAuthenticatedValue = createAuthenticatedIpcWrapper();

    const result = await withAuthenticatedValue(ctx, async () => {
      throw new ResultErrorException(
        'Access denied',
        'FORBIDDEN',
        [{ code: 'MISSING_ROLE', message: 'admin required' }],
        { source: 'spec' },
        403,
      );
    });

    expect(result).toEqual({
      ok: false,
      error: {
        code: 'FORBIDDEN',
        message: 'Access denied',
        details: [{ code: 'MISSING_ROLE', message: 'admin required' }],
        context: { source: 'spec' },
      },
    });
  });

  it('does not infer auth state from arbitrary error messages', async () => {
    const ctx = createContext({
      requireRequestContext: vi.fn().mockRejectedValue(new Error('AUTH_REQUIRED')),
    });

    const withAuthenticatedValue = createAuthenticatedIpcWrapper();
    const result = await withAuthenticatedValue(ctx, async () => ({ id: 'ignored' }));

    expect(result).toEqual({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'Internal IPC error' },
    });
  });
});

describe('createIpcChannelRegistry (issue #1893)', () => {
  it('records installed channels in order and rolls back LIFO once', () => {
    const removed: string[] = [];
    const ipcMain = {
      handle: vi.fn(),
      removeHandler: vi.fn((channel: string) => removed.push(channel)),
    };
    const registry = createIpcChannelRegistry(ipcMain);
    const order: string[] = [];

    expect(
      registry.install('a:one', () => {
        order.push('one');
      }),
    ).toBe(true);
    expect(registry.install('a:two', () => order.push('two'))).toBe(true);
    expect(registry.install('a:one', () => order.push('dup'))).toBe(false);
    expect(order).toEqual(['one', 'two']);
    expect(registry.installed).toEqual(['a:one', 'a:two']);

    registry.rollback();
    registry.rollback();
    expect(removed).toEqual(['a:two', 'a:one']);

    registry.removeAll(['x:one']);
    expect(removed).toEqual(['a:two', 'a:one', 'x:one']);
  });
});

describe('registerValidatedIpcChannel (issue #1893)', () => {
  const schema = {
    safeParse: (data: unknown) =>
      typeof data === 'object' && data !== null && 'id' in data
        ? { success: true as const, data: data as { id: string } }
        : { success: false as const, error: { issues: [{ path: [], message: 'id required' }] } },
  };

  it('validates object payloads through the injected adapter and calls the controller', async () => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const ipcMain = {
      handle: vi.fn(
        (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
          handlers.set(channel, listener);
        },
      ),
      removeHandler: vi.fn(),
    };
    const controller = vi.fn(async (input: { id: string }) => ({ ok: true, data: input.id }));
    const adapter = vi.fn(
      (
        _schema: typeof schema,
        controllerFn: (data: { id: string }, context: { identityId: string }) => Promise<unknown>,
        project: (args: unknown) => unknown,
      ) =>
        async (_event: unknown, args: unknown) => {
          const parsed = _schema.safeParse(project(args));
          if (!parsed.success) return { ok: false, error: { code: 'VALIDATION_ERROR' } };
          return controllerFn(parsed.data, { identityId: 'identity-1' });
        },
    );

    const listener = registerValidatedIpcChannel({
      ipcMain,
      channel: 'test:validated',
      schema,
      adapter: adapter as never,
      controllerFn: controller as never,
    });

    expect(ipcMain.handle).toHaveBeenCalledWith('test:validated', listener);
    await expect(listener({}, { id: 'row-1' })).resolves.toEqual({ ok: true, data: 'row-1' });
    await expect(listener({}, { nope: true })).resolves.toMatchObject({
      ok: false,
      error: { code: 'VALIDATION_ERROR' },
    });
    expect(controller).toHaveBeenCalledTimes(1);
  });

  it('collects positional arguments for positional-payload channels', async () => {
    const handler = vi.fn();
    const ipcMain = { handle: vi.fn(), removeHandler: vi.fn() };
    const schema = {
      safeParse: (data: unknown) =>
        Array.isArray(data)
          ? { success: true as const, data }
          : { success: false as const, error: { issues: [] } },
    };
    const adapter = vi.fn(
      (
        _schema: typeof schema,
        controllerFn: (data: unknown[], context: { identityId: string }) => Promise<unknown>,
        project: (args: unknown) => unknown,
      ) =>
        async (_event: unknown, args: unknown) => {
          const parsed = _schema.safeParse(project(args));
          return parsed.success
            ? controllerFn(parsed.data, { identityId: 'identity-1' })
            : { ok: false, error: { code: 'VALIDATION_ERROR' } };
        },
    );
    registerValidatedIpcChannel({
      ipcMain,
      channel: 'test:positional',
      schema,
      payload: 'positional',
      adapter: adapter as never,
      controllerFn: handler as never,
      project: (args) => args,
    });
    await ipcMain.handle.mock.calls[0]![1]({}, 'goal-1', { expectedVersion: 2 });
    expect(handler).toHaveBeenCalledWith(['goal-1', { expectedVersion: 2 }], {
      identityId: 'identity-1',
    });
  });
});

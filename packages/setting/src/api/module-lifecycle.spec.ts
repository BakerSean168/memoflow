/**
 * Setting API Module Lifecycle Spec
 * 设置 API 模块生命周期测试
 *
 * Verifies that createSettingApiModule is a pure transport/lifecycle adapter:
 * it wires routes, starts the already-assembled instance, owns a per-handle
 * state machine (single registration, terminal states, idempotent destroy),
 * cleans up on start failure, and never touches `db`.
 *
 * 验证 createSettingApiModule 是纯传输/生命周期适配器：
 * 挂载路由、启动已装配实例、维护每个 handle 的状态机（单次注册、
 * 终态、destroy 幂等）、start 失败时清理，且完全不触碰 `db`。
 */

import type { Express, Router } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SettingModuleInstance } from '../server/infrastructure';
import { createSettingApiModule, type SettingApiModuleContext } from './module';

function createFakeInstance() {
  const api = {
    getPreferenceProfile: vi.fn(),
    getPreferenceNamespace: vi.fn(),
    patchPreferenceNamespace: vi.fn(),
    resetPreferenceNamespace: vi.fn(),
    resetUserPreferences: vi.fn(),
    importSettings: vi.fn(),
    exportSettings: vi.fn(),
  };
  const portableCapability = { key: 'preferences', schemaVersion: 3 } as never;
  const start = vi.fn();
  const dispose = vi.fn();
  const instance = {
    userPreferenceRepository: {} as never,
    preferenceService: {} as never,
    userTimeContextPort: {} as never,
    portableCapability,
    useCases: {} as never,
    api,
    start,
    dispose,
  } as unknown as SettingModuleInstance;
  return { instance, api, portableCapability, start, dispose };
}

function createFakeContext(): SettingApiModuleContext {
  return {
    app: {} as Express,
    router: { use: vi.fn(), stack: [] } as unknown as Router,
    middleware: {
      auth: vi.fn(),
      requireRole: vi.fn(() => vi.fn()),
    },
    openApiRegistry: {
      registerPath: vi.fn(),
      register: vi.fn(),
    },
  };
}

describe('createSettingApiModule lifecycle', () => {
  let fake: ReturnType<typeof createFakeInstance>;
  let context: SettingApiModuleContext;

  beforeEach(() => {
    fake = createFakeInstance();
    context = createFakeContext();
  });

  it('exposes the owner portability capability without composing Data Portability internally', () => {
    const moduleDef = createSettingApiModule({ instance: fake.instance });
    expect(moduleDef.portableCapability).toBe(fake.portableCapability);
  });

  it('register wires routes once, starts once, and never touches db', async () => {
    const moduleDef = createSettingApiModule({ instance: fake.instance });

    // No db property on the context: register must still work.
    // 上下文没有 db 属性：register 必须照常工作。
    const contextWithoutDb = { ...context } as SettingApiModuleContext;
    delete (contextWithoutDb as Record<string, unknown>).db;

    await expect(moduleDef.register(contextWithoutDb)).resolves.toBeUndefined();

    const routerUse = context.router.use as ReturnType<typeof vi.fn>;
    expect(routerUse).toHaveBeenCalledTimes(1);
    expect(routerUse).toHaveBeenCalledWith('/settings', expect.anything());

    expect(
      (context.openApiRegistry?.registerPath as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBeGreaterThan(0);

    expect(fake.start).toHaveBeenCalledTimes(1);
  });

  it('throws on a second register() call (single registration per handle)', async () => {
    const moduleDef = createSettingApiModule({ instance: fake.instance });

    await moduleDef.register(context);
    await expect(moduleDef.register(context)).rejects.toThrow(/only register once/);
    expect(fake.start).toHaveBeenCalledTimes(1);
  });

  it('throws on register() after destroy()', async () => {
    const moduleDef = createSettingApiModule({ instance: fake.instance });

    await moduleDef.register(context);
    await moduleDef.destroy?.();

    await expect(moduleDef.register(context)).rejects.toThrow(/only register once/);
  });

  it('destroy disposes exactly once and is idempotent', async () => {
    const moduleDef = createSettingApiModule({ instance: fake.instance });

    await moduleDef.destroy?.();
    expect(fake.dispose).toHaveBeenCalledTimes(1);

    await moduleDef.destroy?.();
    await moduleDef.destroy?.();
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes and rethrows when start() throws, leaving a handle that cannot be re-registered', async () => {
    fake.start.mockImplementation(() => {
      throw new Error('start failed');
    });

    const moduleDef = createSettingApiModule({ instance: fake.instance });

    await expect(moduleDef.register(context)).rejects.toThrow('start failed');
    expect(fake.dispose).toHaveBeenCalledTimes(1);

    await expect(moduleDef.register(context)).rejects.toThrow(/only register once/);
    expect(fake.start).toHaveBeenCalledTimes(1);
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });

  it('does not mount any route on the host router when start() throws', async () => {
    fake.start.mockImplementation(() => {
      throw new Error('start failed');
    });

    const routerUse = context.router.use as ReturnType<typeof vi.fn>;
    const moduleDef = createSettingApiModule({ instance: fake.instance });

    await expect(moduleDef.register(context)).rejects.toThrow('start failed');
    expect(routerUse).not.toHaveBeenCalled();
    expect(fake.start).toHaveBeenCalledTimes(1);
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });

  it('destroy() after a failed registration does not dispose a second time', async () => {
    fake.start.mockImplementation(() => {
      throw new Error('start failed');
    });

    const moduleDef = createSettingApiModule({ instance: fake.instance });

    await expect(moduleDef.register(context)).rejects.toThrow('start failed');
    expect(fake.dispose).toHaveBeenCalledTimes(1);

    await moduleDef.destroy?.();
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });

  it('rolls back the mount on the host router when router.use() throws', async () => {
    const preExisting = { name: '<pre-existing>' };
    const routerStub = {
      stack: [preExisting],
      use: vi.fn().mockImplementationOnce(() => {
        throw new Error('mount failed');
      }),
    } as unknown as Router;

    const mountContext = { ...context, router: routerStub } as SettingApiModuleContext;
    const moduleDef = createSettingApiModule({ instance: fake.instance });

    await expect(moduleDef.register(mountContext)).rejects.toThrow('mount failed');
    expect(fake.start).toHaveBeenCalledTimes(1);
    expect(fake.dispose).toHaveBeenCalledTimes(1);
    expect((routerStub as unknown as { stack: unknown[] }).stack).toEqual([preExisting]);

    await moduleDef.destroy?.();
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });

  it('rethrows the original registration error even if dispose also throws', async () => {
    fake.start.mockImplementation(() => {
      throw new Error('start failed');
    });
    fake.dispose.mockImplementation(() => {
      throw new Error('dispose failed');
    });

    const moduleDef = createSettingApiModule({ instance: fake.instance });

    await expect(moduleDef.register(context)).rejects.toThrow('start failed');
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });
});

import { describe, expect, it, vi } from 'vitest';
import {
  DesktopPerformanceChannels,
  resolveMemoryPolicyTimings,
} from '@memoflow/desktop-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import type { ElectronBridge } from '@memoflow/desktop-contracts';
import type { IResultIpcClient } from '@memoflow/ipc-client';
import { createDesktopPerformanceService } from './desktop-performance-service';

const snapshot = {
  memoryPolicy: 'balanced' as const,
  timings: resolveMemoryPolicyTimings('balanced'),
};
describe('desktop performance renderer adapter', () => {
  it('validates responses and passes patches and failure snapshots through', async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce(ok(snapshot))
      .mockResolvedValueOnce(ok({ success: false, snapshot }))
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(fail({ code: 'SERVICE_UNAVAILABLE', message: 'Unavailable' }));
    const service = createDesktopPerformanceService(
      { invoke } as IResultIpcClient,
      { on: vi.fn(), off: vi.fn() } as unknown as ElectronBridge,
    );
    expect(await service.get()).toEqual(ok(snapshot));
    expect(await service.update({ memoryPolicy: 'memory-saver' })).toEqual(
      ok({ success: false, snapshot }),
    );
    expect(invoke).toHaveBeenCalledWith(DesktopPerformanceChannels.UPDATE, {
      memoryPolicy: 'memory-saver',
    });
    expect((await service.get()).ok).toBe(false);
    expect((await service.get()).ok).toBe(false);
  });
  it('accepts only valid changed events and stops delivery after unsubscribe', () => {
    const bridge = { on: vi.fn(), off: vi.fn() };
    const service = createDesktopPerformanceService(
      { invoke: vi.fn() } as IResultIpcClient,
      bridge as unknown as ElectronBridge,
    );
    const listener = vi.fn();
    const off = service.subscribe(listener);
    const handler = bridge.on.mock.calls[0][1];
    handler({});
    handler(snapshot);
    expect(listener).toHaveBeenCalledExactlyOnceWith(snapshot);
    off();
    handler(snapshot);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(bridge.off).toHaveBeenCalledWith(DesktopPerformanceChannels.CHANGED, handler);
  });
});

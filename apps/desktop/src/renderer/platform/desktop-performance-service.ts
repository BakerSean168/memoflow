import {
  DesktopPerformanceChannels,
  DesktopPerformanceSnapshotSchema,
  DesktopPerformanceUpdateSchema,
} from '@memoflow/desktop-contracts';
import type { DesktopPerformanceService } from '@memoflow/app-vue/di';
import type { ElectronBridge } from '@memoflow/desktop-contracts';
import type { IResultIpcClient } from '@memoflow/ipc-client';
import { fail, ok } from '@memoflow/transport-contracts/result';

export function createDesktopPerformanceService(
  ipc: IResultIpcClient,
  bridge: ElectronBridge,
): DesktopPerformanceService {
  return {
    async get() {
      const result = await ipc.invoke<unknown>(DesktopPerformanceChannels.GET);
      if (!result.ok) return result;
      const parsed = DesktopPerformanceSnapshotSchema.safeParse(result.data);
      return parsed.success
        ? ok(parsed.data)
        : fail({
            code: 'INTERNAL_ERROR',
            message: 'Invalid memory policy response',
          });
    },
    async update(patch) {
      const result = await ipc.invoke<unknown>(DesktopPerformanceChannels.UPDATE, patch);
      if (!result.ok) return result;
      const parsed = DesktopPerformanceUpdateSchema.safeParse(result.data);
      return parsed.success
        ? ok(parsed.data)
        : fail({
            code: 'INTERNAL_ERROR',
            message: 'Invalid memory policy response',
          });
    },
    subscribe(listener) {
      let active = true;
      const handler = (...args: unknown[]) => {
        const parsed = DesktopPerformanceSnapshotSchema.safeParse(args[0]);
        if (active && parsed.success) listener(parsed.data);
      };
      bridge.on(DesktopPerformanceChannels.CHANGED, handler);
      return () => {
        active = false;
        bridge.off(DesktopPerformanceChannels.CHANGED, handler);
      };
    },
  };
}

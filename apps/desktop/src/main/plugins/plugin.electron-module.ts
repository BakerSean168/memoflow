import type { IElectronModule } from '@memoflow/desktop-contracts';
import type { PluginRuntimeSupervisor } from './plugin-runtime-supervisor';

/** Lifecycle seam for the per-profile composition root; never registers arbitrary plugin IPC. */
export function createPluginElectronModule(supervisor: PluginRuntimeSupervisor): IElectronModule {
  return {
    name: 'plugins',
    register: () => supervisor.registry.load(),
    destroy: () => supervisor.destroy(),
  };
}

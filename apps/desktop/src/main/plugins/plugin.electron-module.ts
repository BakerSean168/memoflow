import type { IElectronModule } from '@memoflow/desktop-contracts';
import type { PluginRuntimeSupervisor } from './plugin-runtime-supervisor';
import type { PluginUiHostPorts, PluginUiRuntime } from './plugin-ui-runtime';

/** Lifecycle seam for the per-profile composition root; never registers arbitrary plugin IPC. */
export function createPluginElectronModule(
  supervisor: PluginRuntimeSupervisor,
  ui?: { readonly runtime: PluginUiRuntime; readonly ports?: PluginUiHostPorts },
): IElectronModule {
  return {
    name: 'plugins',
    async register() {
      await supervisor.registry.load();
      if (ui?.ports) ui.runtime.attach(ui.ports);
    },
    async destroy() {
      ui?.runtime.detach();
      await supervisor.destroy();
    },
  };
}

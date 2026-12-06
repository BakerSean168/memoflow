import { PluginChannels, type IElectronModule } from '@memoflow/desktop-contracts';
import type { PluginRuntimeSupervisor } from './plugin-runtime-supervisor';
import type { PluginUiHostPorts, PluginUiRuntime } from './plugin-ui-runtime';
import type { PluginCardService } from './plugin-cards';

/** Lifecycle seam for the per-profile composition root; never registers arbitrary plugin IPC. */
export function createPluginElectronModule(
  supervisor: PluginRuntimeSupervisor,
  ui?: {
    readonly runtime: PluginUiRuntime;
    readonly ports?: PluginUiHostPorts;
    readonly cards?: PluginCardService;
  },
): IElectronModule {
  return {
    name: 'plugins',
    async register() {
      await supervisor.registry.load();
      const host = ui;
      if (!host?.ports) return;
      host.runtime.attach(host.ports);
      const cards = host.cards;
      if (cards) {
        host.ports.ipc.handle(PluginChannels.CARDS_READ, (_event, payload) =>
          cards.readRequest(payload),
        );
        host.ports.ipc.handle(PluginChannels.CARDS_READ_ALL, (_event, payload) =>
          cards.readAllRequest(payload),
        );
      }
    },
    async destroy() {
      if (ui?.ports) ui.ports.ipc.removeHandler(PluginChannels.CARDS_READ);
      if (ui?.ports) ui.ports.ipc.removeHandler(PluginChannels.CARDS_READ_ALL);
      ui?.runtime.detach();
      await supervisor.destroy();
    },
  };
}

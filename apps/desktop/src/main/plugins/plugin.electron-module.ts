import { PluginChannels, type IElectronModule } from '@memoflow/desktop-contracts';
import type { PluginRuntimeSupervisor } from './plugin-runtime-supervisor';
import type { PluginUiHostPorts, PluginUiRuntime } from './plugin-ui-runtime';
import type { PluginCardService } from './plugin-cards';
import type { PluginManagementService } from './plugin-management';

/** Lifecycle seam for the per-profile composition root; never registers arbitrary plugin IPC. */
export function createPluginElectronModule(
  supervisor: PluginRuntimeSupervisor,
  ui?: {
    readonly runtime: PluginUiRuntime;
    readonly ports?: PluginUiHostPorts;
    readonly cards?: PluginCardService;
    readonly management?: PluginManagementService;
  },
  developmentUpdate?: { pluginId: string; archive: string; onError: (error: unknown) => void },
): IElectronModule {
  return {
    name: 'plugins',
    async register() {
      await supervisor.registry.load();
      if (developmentUpdate) {
        try {
          await supervisor.stageDevelopmentUpdate(
            developmentUpdate.pluginId,
            developmentUpdate.archive,
          );
        } catch (error) {
          developmentUpdate.onError(error);
        }
      }
      await supervisor.restoreEnabled();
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
      const management = host.management;
      if (management) {
        const notify = async (work: Promise<unknown>) => {
          const response = await work;
          host.ports!.ipc.send(PluginChannels.MANAGEMENT_CHANGED, {});
          return response;
        };
        host.ports.ipc.handle(PluginChannels.MANAGEMENT_INSTALL, (_event, payload) =>
          notify(management.installRequest(payload)),
        );
        host.ports.ipc.handle(PluginChannels.MANAGEMENT_LIST, (_event, payload) =>
          management.listRequest(payload),
        );
        host.ports.ipc.handle(PluginChannels.MANAGEMENT_ENABLE, (_event, payload) =>
          notify(management.enableRequest(payload)),
        );
        host.ports.ipc.handle(PluginChannels.MANAGEMENT_DISABLE, (_event, payload) =>
          notify(management.disableRequest(payload)),
        );
        host.ports.ipc.handle(PluginChannels.MANAGEMENT_UNINSTALL, (_event, payload) =>
          notify(management.uninstallRequest(payload)),
        );
        host.ports.ipc.handle(PluginChannels.MANAGEMENT_UPDATE, (_event, payload) =>
          notify(management.updateRequest(payload)),
        );
        host.ports.ipc.handle(PluginChannels.MANAGEMENT_GRANTS_WRITE, (_event, payload) =>
          notify(management.writeGrantsRequest(payload)),
        );
      }
    },
    async destroy() {
      if (ui?.ports) {
        for (const channel of [
          PluginChannels.CARDS_READ,
          PluginChannels.CARDS_READ_ALL,
          PluginChannels.MANAGEMENT_INSTALL,
          PluginChannels.MANAGEMENT_LIST,
          PluginChannels.MANAGEMENT_ENABLE,
          PluginChannels.MANAGEMENT_DISABLE,
          PluginChannels.MANAGEMENT_UNINSTALL,
          PluginChannels.MANAGEMENT_UPDATE,
          PluginChannels.MANAGEMENT_GRANTS_WRITE,
        ])
          ui.ports.ipc.removeHandler(channel);
      }
      ui?.runtime.detach();
      await supervisor.destroy();
    },
  };
}

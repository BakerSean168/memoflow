/** Canonical Temporal Engine read-only diagnostics Electron transport. */
import { ipcMain } from 'electron';
import { SchedulerChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import type { ScheduledInvocationDiagnosticQuery } from '@memoflow/schedule-contracts';
import {
  createDomainApiModule,
  createIpcChannelRegistry,
  type IpcChannelRegistry,
} from '@memoflow/host-runtime/electron-ipc';
import { createLogger } from '@memoflow/utils/logger';
import type { SchedulerModuleInstance } from '../server/infrastructure';
import { SchedulerController } from '../server/transport';
import { withAuthenticatedValue } from './authenticated-ipc';

const logger = createLogger('SchedulerElectron');
const schedulerChannels = Object.values(SchedulerChannels);

export interface SchedulerElectronModuleDef {
  readonly name: string;
  register(context: IElectronModuleContext): Promise<void>;
  destroy(): Promise<void>;
  readonly runtime: { start(): Promise<void>; stop(): Promise<void> };
}
export interface SchedulerElectronModuleOptions {
  readonly instance: SchedulerModuleInstance;
}

export function createSchedulerElectronModule(
  options: SchedulerElectronModuleOptions,
): SchedulerElectronModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createSchedulerElectronModule requires options.instance');
  }
  let runtimeStarted = false;
  const runtime = {
    async start() {
      if (runtimeStarted) return;
      await options.instance.start();
      runtimeStarted = true;
      logger.info('Scheduler runtime started');
    },
    async stop() {
      if (!runtimeStarted) return;
      await options.instance.dispose();
      runtimeStarted = false;
      logger.info('Scheduler runtime stopped');
    },
  };

  // Created lazily per register() call so each handle owns exactly the
  // channels it installed.
  let registry: IpcChannelRegistry | null = null;

  const handle = createDomainApiModule<IElectronModuleContext>({
    name: 'Scheduler',
    errorLabel: 'SchedulerElectronModule',
    instance: options.instance,
    register(ctx) {
      const channels = createIpcChannelRegistry(ipcMain);
      registry = channels;
      const install = <T>(channel: string, fn: () => T) =>
        channels.install(channel, () => void fn());

      try {
        const controller = new SchedulerController(options.instance.api);
        install(SchedulerChannels.INVOCATION_LIST, () =>
          ipcMain.handle(
            SchedulerChannels.INVOCATION_LIST,
            async (_event, query?: ScheduledInvocationDiagnosticQuery) =>
              withAuthenticatedValue(ctx, (requestContext) =>
                controller.listInvocations(query ?? {}, requestContext),
              ),
          ),
        );
        install(SchedulerChannels.INVOCATION_GET_BY_ID, () =>
          ipcMain.handle(
            SchedulerChannels.INVOCATION_GET_BY_ID,
            async (_event, invocationId: string) =>
              withAuthenticatedValue(ctx, (requestContext) =>
                controller.getInvocation(invocationId, requestContext),
              ),
          ),
        );
        install(SchedulerChannels.INVOCATION_GET_DUE, () =>
          ipcMain.handle(SchedulerChannels.INVOCATION_GET_DUE, async () =>
            withAuthenticatedValue(ctx, (requestContext) =>
              controller.listDueInvocations(requestContext),
            ),
          ),
        );
      } catch (error) {
        channels.rollback();
        throw error;
      }
    },
    onDestroy() {
      registry?.removeAll(schedulerChannels);
    },
  });

  return {
    ...handle,
    runtime,
  };
}

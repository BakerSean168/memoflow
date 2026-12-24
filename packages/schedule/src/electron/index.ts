/** Planner/Calendar Electron transport. Worker diagnostics live in @memoflow/scheduler/electron. */
import { ipcMain } from 'electron';
import { ok } from '@memoflow/transport-contracts/result';
import { ScheduleChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import {
  createDomainApiModule,
  createIpcChannelRegistry,
  type IpcChannelRegistry,
} from '@memoflow/host-runtime/electron-ipc';
import { createLogger } from '@memoflow/utils/logger';
import type { ScheduleModuleInstance } from '../server/infrastructure';
import { ScheduleEventController } from '../server/transport';
import { withAuthenticatedValue } from './authenticated-ipc';

const logger = createLogger('ScheduleElectron');
const calendarChannels = [
  ScheduleChannels.LIST,
  ScheduleChannels.LIST_BY_DATE_RANGE,
  ScheduleChannels.GET,
  ScheduleChannels.CREATE,
  ScheduleChannels.UPDATE,
  ScheduleChannels.DELETE,
  ScheduleChannels.GET_CONFLICTS,
  ScheduleChannels.DETECT_CONFLICTS,
  ScheduleChannels.CREATE_WITH_CONFLICT_DETECTION,
  ScheduleChannels.RESOLVE_CONFLICT,
] as const;

export interface ScheduleElectronModuleDef {
  readonly name: string;
  register(context: IElectronModuleContext): Promise<void>;
  destroy(): Promise<void>;
  readonly runtime: { start(): Promise<void>; stop(): Promise<void> };
}
export interface ScheduleElectronModuleOptions {
  readonly instance: ScheduleModuleInstance;
}

export function createScheduleElectronModule(
  options: ScheduleElectronModuleOptions,
): ScheduleElectronModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createScheduleElectronModule requires options.instance');
  }
  let runtimeStarted = false;
  const runtime = {
    async start() {
      if (runtimeStarted) return;
      await options.instance.start();
      runtimeStarted = true;
      logger.info('Schedule Calendar runtime started');
    },
    async stop() {
      if (!runtimeStarted) return;
      await options.instance.dispose();
      runtimeStarted = false;
      logger.info('Schedule Calendar runtime stopped');
    },
  };

  // Created lazily per register() call so each handle owns exactly the
  // channels it installed.
  let registry: IpcChannelRegistry | null = null;

  const handle = createDomainApiModule<IElectronModuleContext>({
    name: 'Schedule',
    errorLabel: 'ScheduleElectronModule',
    instance: options.instance,
    register(ctx) {
      const channels = createIpcChannelRegistry(ipcMain);
      registry = channels;
      const install = <T>(channel: string, fn: () => T) =>
        channels.install(channel, () => void fn());

      try {
        const controller = new ScheduleEventController(options.instance.eventApi);
        install(ScheduleChannels.LIST, () =>
          ipcMain.handle(ScheduleChannels.LIST, async () =>
            withAuthenticatedValue(ctx, (requestContext) => controller.getAll(requestContext)),
          ),
        );
        install(ScheduleChannels.LIST_BY_DATE_RANGE, () =>
          ipcMain.handle(ScheduleChannels.LIST_BY_DATE_RANGE, async (_event, params) =>
            withAuthenticatedValue(ctx, (requestContext) =>
              controller.getByTimeRange(params ?? {}, requestContext),
            ),
          ),
        );
        install(ScheduleChannels.GET, () =>
          ipcMain.handle(ScheduleChannels.GET, async (_event, id) =>
            withAuthenticatedValue(ctx, (requestContext) => controller.get(id, requestContext)),
          ),
        );
        install(ScheduleChannels.CREATE, () =>
          ipcMain.handle(ScheduleChannels.CREATE, async (_event, dto) =>
            withAuthenticatedValue(ctx, (requestContext) => controller.create(dto, requestContext)),
          ),
        );
        install(ScheduleChannels.UPDATE, () =>
          ipcMain.handle(ScheduleChannels.UPDATE, async (_event, id, dto) =>
            withAuthenticatedValue(ctx, (requestContext) =>
              controller.update(id, dto, requestContext),
            ),
          ),
        );
        install(ScheduleChannels.DELETE, () =>
          ipcMain.handle(ScheduleChannels.DELETE, async (_event, id, input) =>
            withAuthenticatedValue(ctx, async (requestContext) => {
              const payload = typeof input === 'number' ? { expectedVersion: input } : input;
              const result = await controller.delete(id, payload, requestContext);
              return result.ok ? ok(null) : result;
            }),
          ),
        );
        install(ScheduleChannels.GET_CONFLICTS, () =>
          ipcMain.handle(ScheduleChannels.GET_CONFLICTS, async (_event, id) =>
            withAuthenticatedValue(ctx, (requestContext) =>
              controller.getConflicts(id, requestContext),
            ),
          ),
        );
        install(ScheduleChannels.DETECT_CONFLICTS, () =>
          ipcMain.handle(ScheduleChannels.DETECT_CONFLICTS, async (_event, params) =>
            withAuthenticatedValue(ctx, (requestContext) =>
              controller.detectConflicts(params, requestContext),
            ),
          ),
        );
        install(ScheduleChannels.CREATE_WITH_CONFLICT_DETECTION, () =>
          ipcMain.handle(ScheduleChannels.CREATE_WITH_CONFLICT_DETECTION, async (_event, request) =>
            withAuthenticatedValue(ctx, (requestContext) =>
              controller.createWithConflictDetection(request, requestContext),
            ),
          ),
        );
        install(ScheduleChannels.RESOLVE_CONFLICT, () =>
          ipcMain.handle(ScheduleChannels.RESOLVE_CONFLICT, async (_event, scheduleId, request) =>
            withAuthenticatedValue(ctx, (requestContext) =>
              controller.resolveConflict(scheduleId, request, requestContext),
            ),
          ),
        );
      } catch (error) {
        channels.rollback();
        throw error;
      }
    },
    onDestroy() {
      registry?.removeAll(calendarChannels);
    },
  });

  return {
    ...handle,
    runtime,
  };
}

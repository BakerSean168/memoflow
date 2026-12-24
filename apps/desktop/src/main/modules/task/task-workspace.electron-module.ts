import { ipcMain } from 'electron';
import {
  TaskWorkspaceChannels,
  type IElectronModule,
  type IElectronModuleContext,
} from '@memoflow/desktop-contracts';
import {
  registerAuthenticatedIdentityIpcChannel,
  withAuthenticatedIdentity,
} from '@memoflow/host-runtime/electron-ipc';
import { GetTaskWorkspaceInvocationSchema } from '@memoflow/task-workspace-contracts';
import type { TaskWorkspaceApplicationPort } from '@memoflow/task';

export function createTaskWorkspaceElectronModule(options: {
  readonly port: TaskWorkspaceApplicationPort;
}): IElectronModule {
  return {
    name: 'TaskWorkspace',
    register(context: IElectronModuleContext) {
      registerAuthenticatedIdentityIpcChannel({
        ipcMain,
        channel: TaskWorkspaceChannels.GET,
        schema: GetTaskWorkspaceInvocationSchema,
        invalidMessage: 'Invalid Task Workspace query',
        authenticate: (run) => withAuthenticatedIdentity(context, run),
        run: (input, identityId) => {
          const { planId, ...request } = input;
          return options.port.getWorkspace(identityId, planId, request);
        },
      });
    },
    destroy() {
      ipcMain.removeHandler(TaskWorkspaceChannels.GET);
    },
  };
}

import { ipcMain } from 'electron';
import {
  GoalWorkspaceChannels,
  type IElectronModule,
  type IElectronModuleContext,
} from '@memoflow/desktop-contracts';
import {
  registerAuthenticatedIdentityIpcChannel,
  withAuthenticatedIdentity,
} from '@memoflow/host-runtime/electron-ipc';
import {
  GetGoalWorkspaceInvocationSchema,
  GoalWorkspaceKnowledgePageInvocationSchema,
  GoalWorkspaceTaskPageInvocationSchema,
} from '@memoflow/goal-workspace-contracts';
import type { GoalWorkspaceApplicationPort } from '@memoflow/goal';

const goalWorkspaceChannels = [
  GoalWorkspaceChannels.GET,
  GoalWorkspaceChannels.TASKS,
  GoalWorkspaceChannels.KNOWLEDGE,
] as const;

export function createGoalWorkspaceElectronModule(options: {
  readonly port: GoalWorkspaceApplicationPort;
}): IElectronModule {
  let registered = false;
  return {
    name: 'GoalWorkspace',
    register(context: IElectronModuleContext) {
      if (registered) throw new Error('GoalWorkspaceElectronModule may only register once');
      registered = true;

      registerAuthenticatedIdentityIpcChannel({
        ipcMain,
        channel: GoalWorkspaceChannels.GET,
        schema: GetGoalWorkspaceInvocationSchema,
        invalidMessage: 'Invalid Goal Workspace query',
        authenticate: (run) => withAuthenticatedIdentity(context, run),
        run: (input, identityId) => {
          const { goalId, ...request } = input;
          return options.port.getWorkspace(identityId, goalId, request);
        },
      });
      registerAuthenticatedIdentityIpcChannel({
        ipcMain,
        channel: GoalWorkspaceChannels.TASKS,
        schema: GoalWorkspaceTaskPageInvocationSchema,
        invalidMessage: 'Invalid Goal Workspace task query',
        authenticate: (run) => withAuthenticatedIdentity(context, run),
        run: (input, identityId) => {
          const { goalId, ...request } = input;
          return options.port.listTasks(identityId, goalId, request);
        },
      });
      registerAuthenticatedIdentityIpcChannel({
        ipcMain,
        channel: GoalWorkspaceChannels.KNOWLEDGE,
        schema: GoalWorkspaceKnowledgePageInvocationSchema,
        invalidMessage: 'Invalid Goal Workspace knowledge query',
        authenticate: (run) => withAuthenticatedIdentity(context, run),
        run: (input, identityId) => {
          const { goalId, ...request } = input;
          return options.port.listKnowledge(identityId, goalId, request);
        },
      });
    },
    destroy() {
      for (const channel of goalWorkspaceChannels) ipcMain.removeHandler(channel);
    },
  };
}

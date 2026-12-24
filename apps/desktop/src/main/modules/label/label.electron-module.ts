import { ipcMain } from 'electron';
import {
  LabelChannels,
  type IElectronModule,
  type IElectronModuleContext,
} from '@memoflow/desktop-contracts';
import {
  registerAuthenticatedIdentityIpcChannel,
  withAuthenticatedIdentity,
} from '@memoflow/host-runtime/electron-ipc';
import { CreateLabelReqSchema, ListLabelsReqSchema } from '@memoflow/label-contracts';
import { ok } from '@memoflow/transport-contracts/result';
import type { LabelService } from '@memoflow/label';
import { toLabelClientDTO } from '@memoflow/label/client';

export interface LabelElectronModuleOptions {
  readonly service: Pick<LabelService, 'list' | 'create'>;
}

export function createLabelElectronModule(options: LabelElectronModuleOptions): IElectronModule {
  let registered = false;
  return {
    name: 'Label',
    register(context: IElectronModuleContext) {
      if (registered) throw new Error('LabelElectronModule may only register once');
      registered = true;

      registerAuthenticatedIdentityIpcChannel({
        ipcMain,
        channel: LabelChannels.LIST,
        schema: ListLabelsReqSchema,
        invalidMessage: 'Invalid label query',
        authenticate: (run) => withAuthenticatedIdentity(context, run),
        project: (request) => request ?? {},
        run: async (input, identityId) => {
          const labels = await options.service.list({ identityId, ...input });
          return ok(labels.map(toLabelClientDTO));
        },
      });

      registerAuthenticatedIdentityIpcChannel({
        ipcMain,
        channel: LabelChannels.CREATE,
        schema: CreateLabelReqSchema,
        invalidMessage: 'Invalid label request',
        authenticate: (run) => withAuthenticatedIdentity(context, run),
        run: async (input, identityId) => {
          const label = await options.service.create({ identityId, ...input });
          return ok(toLabelClientDTO(label));
        },
      });
    },
    destroy() {
      ipcMain.removeHandler(LabelChannels.LIST);
      ipcMain.removeHandler(LabelChannels.CREATE);
    },
  };
}

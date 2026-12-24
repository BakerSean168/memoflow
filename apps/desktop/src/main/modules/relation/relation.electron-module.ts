import { ipcMain } from 'electron';
import {
  RelationChannels,
  type IElectronModule,
  type IElectronModuleContext,
} from '@memoflow/desktop-contracts';
import {
  registerAuthenticatedIdentityIpcChannel,
  withAuthenticatedIdentity,
} from '@memoflow/host-runtime/electron-ipc';
import {
  BindGoalKnowledgeNoteReqSchema,
  GoalKnowledgeLinkReqSchema,
  GoalKnowledgeListReqSchema,
  GoalsForKnowledgeReqSchema,
  type BindGoalKnowledgeNoteReq,
  type BindGoalKnowledgeNoteRes,
  type GoalsForKnowledgeReq,
  type KnowledgeSubjectLink,
} from '@memoflow/relation-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import type { GoalKnowledgeService } from '@memoflow/relation';
import { LocalVaultRuntimeError } from '@memoflow/repository/electron';
import { BindGoalKnowledgeNoteError } from './bind-goal-knowledge-note';

export interface GoalKnowledgeElectronModuleOptions {
  readonly service: Pick<
    GoalKnowledgeService,
    'link' | 'unlink' | 'listForGoal' | 'listGoalsForKnowledge'
  >;
  /** Desktop-only one-command binding; absent on hosts without a Local Vault. */
  readonly bindGoalKnowledgeNote?: (
    identityId: string,
    request: BindGoalKnowledgeNoteReq,
  ) => Promise<BindGoalKnowledgeNoteRes>;
  /** Desktop-only note-side link read; joins Goal and external plugin subjects. */
  readonly listKnowledgeSubjectLinks?: (
    identityId: string,
    request: GoalsForKnowledgeReq,
  ) => Promise<KnowledgeSubjectLink[]>;
}

export function createGoalKnowledgeElectronModule(
  options: GoalKnowledgeElectronModuleOptions,
): IElectronModule {
  let registered = false;
  return {
    name: 'Relation',
    register(context: IElectronModuleContext) {
      if (registered) throw new Error('GoalKnowledgeElectronModule may only register once');
      registered = true;
      registerAuthenticatedIdentityIpcChannel({
        ipcMain,
        channel: RelationChannels.GOAL_KNOWLEDGE_LINK,
        schema: GoalKnowledgeLinkReqSchema,
        invalidMessage: 'Invalid Goal Knowledge link',
        authenticate: (run) => withAuthenticatedIdentity(context, run),
        run: async (input, identityId) => {
          try {
            return ok(await options.service.link(identityId, input));
          } catch {
            return fail({ code: 'NOT_FOUND', message: 'Knowledge document not found' });
          }
        },
      });
      registerAuthenticatedIdentityIpcChannel({
        ipcMain,
        channel: RelationChannels.GOAL_KNOWLEDGE_UNLINK,
        schema: GoalKnowledgeLinkReqSchema,
        invalidMessage: 'Invalid Goal Knowledge unlink',
        authenticate: (run) => withAuthenticatedIdentity(context, run),
        run: async (input, identityId) =>
          ok({ unlinked: await options.service.unlink(identityId, input) }),
      });
      registerAuthenticatedIdentityIpcChannel({
        ipcMain,
        channel: RelationChannels.GOAL_KNOWLEDGE_LIST,
        schema: GoalKnowledgeListReqSchema,
        invalidMessage: 'Invalid Goal id',
        authenticate: (run) => withAuthenticatedIdentity(context, run),
        run: async (input, identityId) => ok(await options.service.listForGoal(identityId, input)),
      });
      registerAuthenticatedIdentityIpcChannel({
        ipcMain,
        channel: RelationChannels.GOAL_KNOWLEDGE_REVERSE_LIST,
        schema: GoalsForKnowledgeReqSchema,
        invalidMessage: 'Invalid Knowledge document reference',
        authenticate: (run) => withAuthenticatedIdentity(context, run),
        run: async (input, identityId) =>
          ok(await options.service.listGoalsForKnowledge(identityId, input)),
      });
      registerAuthenticatedIdentityIpcChannel({
        ipcMain,
        channel: RelationChannels.GOAL_KNOWLEDGE_SUBJECTS,
        schema: GoalsForKnowledgeReqSchema,
        invalidMessage: 'Invalid Knowledge document reference',
        authenticate: (run) => withAuthenticatedIdentity(context, run),
        run: async (input, identityId) => {
          if (!options.listKnowledgeSubjectLinks)
            return fail({
              code: 'SERVICE_UNAVAILABLE',
              message: 'Knowledge note links require the Desktop Local Vault',
            });
          return ok(await options.listKnowledgeSubjectLinks(identityId, input));
        },
      });
      registerAuthenticatedIdentityIpcChannel({
        ipcMain,
        channel: RelationChannels.GOAL_KNOWLEDGE_BIND,
        schema: BindGoalKnowledgeNoteReqSchema,
        invalidMessage: 'Invalid Goal Knowledge note binding',
        authenticate: (run) => withAuthenticatedIdentity(context, run),
        run: async (input, identityId) => {
          if (!options.bindGoalKnowledgeNote)
            return fail({
              code: 'SERVICE_UNAVAILABLE',
              message: 'Goal Knowledge note binding requires the Desktop Local Vault',
            });
          try {
            return ok(await options.bindGoalKnowledgeNote(identityId, input));
          } catch (error) {
            // Keep the failure distinction the old handler lost: a conflict is not
            // a missing document, and an unwritable Vault is not either.
            if (
              error instanceof BindGoalKnowledgeNoteError ||
              error instanceof LocalVaultRuntimeError
            ) {
              return fail({ code: error.code, message: error.message });
            }
            return fail({
              code: 'INTERNAL_ERROR',
              message: 'Goal Knowledge note binding failed',
            });
          }
        },
      });
    },
    destroy() {
      ipcMain.removeHandler(RelationChannels.GOAL_KNOWLEDGE_LINK);
      ipcMain.removeHandler(RelationChannels.GOAL_KNOWLEDGE_UNLINK);
      ipcMain.removeHandler(RelationChannels.GOAL_KNOWLEDGE_LIST);
      ipcMain.removeHandler(RelationChannels.GOAL_KNOWLEDGE_REVERSE_LIST);
      ipcMain.removeHandler(RelationChannels.GOAL_KNOWLEDGE_SUBJECTS);
      ipcMain.removeHandler(RelationChannels.GOAL_KNOWLEDGE_BIND);
    },
  };
}

import { ipcMain } from 'electron';
import {
  RelationChannels,
  type IElectronModule,
  type IElectronModuleContext,
} from '@memoflow/desktop-contracts';
import { withAuthenticatedIdentity } from '@memoflow/host-runtime/electron-ipc';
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
      ipcMain.handle(RelationChannels.GOAL_KNOWLEDGE_LINK, (_event, request: unknown) =>
        withAuthenticatedIdentity(context, async (identityId) => {
          const parsed = GoalKnowledgeLinkReqSchema.safeParse(request);
          if (!parsed.success)
            return fail({ code: 'VALIDATION_ERROR', message: 'Invalid Goal Knowledge link' });
          try {
            return ok(await options.service.link(identityId, parsed.data));
          } catch {
            return fail({ code: 'NOT_FOUND', message: 'Knowledge document not found' });
          }
        }),
      );
      ipcMain.handle(RelationChannels.GOAL_KNOWLEDGE_UNLINK, (_event, request: unknown) =>
        withAuthenticatedIdentity(context, async (identityId) => {
          const parsed = GoalKnowledgeLinkReqSchema.safeParse(request);
          if (!parsed.success)
            return fail({ code: 'VALIDATION_ERROR', message: 'Invalid Goal Knowledge unlink' });
          return ok({ unlinked: await options.service.unlink(identityId, parsed.data) });
        }),
      );
      ipcMain.handle(RelationChannels.GOAL_KNOWLEDGE_LIST, (_event, request: unknown) =>
        withAuthenticatedIdentity(context, async (identityId) => {
          const parsed = GoalKnowledgeListReqSchema.safeParse(request);
          if (!parsed.success)
            return fail({ code: 'VALIDATION_ERROR', message: 'Invalid Goal id' });
          return ok(await options.service.listForGoal(identityId, parsed.data));
        }),
      );
      ipcMain.handle(RelationChannels.GOAL_KNOWLEDGE_REVERSE_LIST, (_event, request: unknown) =>
        withAuthenticatedIdentity(context, async (identityId) => {
          const parsed = GoalsForKnowledgeReqSchema.safeParse(request);
          if (!parsed.success)
            return fail({
              code: 'VALIDATION_ERROR',
              message: 'Invalid Knowledge document reference',
            });
          return ok(await options.service.listGoalsForKnowledge(identityId, parsed.data));
        }),
      );
      ipcMain.handle(RelationChannels.GOAL_KNOWLEDGE_SUBJECTS, (_event, request: unknown) =>
        withAuthenticatedIdentity(context, async (identityId) => {
          const parsed = GoalsForKnowledgeReqSchema.safeParse(request);
          if (!parsed.success)
            return fail({
              code: 'VALIDATION_ERROR',
              message: 'Invalid Knowledge document reference',
            });
          if (!options.listKnowledgeSubjectLinks)
            return fail({
              code: 'SERVICE_UNAVAILABLE',
              message: 'Knowledge note links require the Desktop Local Vault',
            });
          return ok(await options.listKnowledgeSubjectLinks(identityId, parsed.data));
        }),
      );
      ipcMain.handle(RelationChannels.GOAL_KNOWLEDGE_BIND, (_event, request: unknown) =>
        withAuthenticatedIdentity(context, async (identityId) => {
          const parsed = BindGoalKnowledgeNoteReqSchema.safeParse(request);
          if (!parsed.success)
            return fail({
              code: 'VALIDATION_ERROR',
              message: 'Invalid Goal Knowledge note binding',
            });
          if (!options.bindGoalKnowledgeNote)
            return fail({
              code: 'SERVICE_UNAVAILABLE',
              message: 'Goal Knowledge note binding requires the Desktop Local Vault',
            });
          try {
            return ok(await options.bindGoalKnowledgeNote(identityId, parsed.data));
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
        }),
      );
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

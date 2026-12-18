/**
 * Owner write ports for the Desktop local-agent tool host.
 *
 * The `GatewayWritePort` assembled here is the single write surface shared by
 * the native run and external persistent MCP clients. Every mutation goes
 * through the owning domain's PowerSync adapter with an explicit mutation
 * authority, so the connection revision and the tool's write scope are
 * revalidated inside the owner transaction.
 */
import {
  GatewayReadError,
  GatewayGoalCreateSchema,
  GatewayGoalUpdateSchema,
  GatewayKeyResultCreateSchema,
  GatewayKeyResultUpdateSchema,
  GatewayTaskCreateSchema,
  GatewayTaskUpdateSchema,
  GatewayTaskCompleteSchema,
  GatewayRoutineCreateSchema,
  GatewayRoutineUpdateSchema,
  GatewayRoutineDeleteSchema,
  GatewayRoutinePauseSchema,
  GatewayRoutineOverrideSchema,
  NotificationMarkReadInputSchema,
  NotificationMarkReadOutputSchema,
  NotificationMarkUnreadInputSchema,
  NotificationMarkUnreadOutputSchema,
  NotificationPreferencesInputSchema,
  NotificationPreferencesOutputSchema,
  ScheduleCreateInputSchema,
  ScheduleUpdateInputSchema,
  ScheduleRescheduleInputSchema,
  ScheduleDeleteInputSchema,
  ScheduleWriteReceiptSchema,
  ScheduleRescheduleReceiptSchema,
  ScheduleDeleteReceiptSchema,
  projectNotificationFact,
  projectNotificationPreferences,
  type GatewayWriteAuthority,
  type GatewayWritePort,
} from '@memoflow/agent-gateway';
import {
  createGoalPowerSyncAgentMutations,
  createGoalPowerSyncMeasurementReader,
} from '@memoflow/goal';
import { createTaskPowerSyncAgentMutations } from '@memoflow/task';
import { createRoutinePowerSyncAgentMutations } from '@memoflow/routine';
import { assertGoalIntentCanCommit, assertGoalDirectWriteAllowed } from '@memoflow/ai-contracts';
import { BindGoalKnowledgeNoteReqSchema } from '@memoflow/relation-contracts';
import { assertRelationWriteVisible } from '@memoflow/agent-gateway/server';
import type { LocalToolContext } from '@memoflow/ai';
import type { UserTimeContextPort } from '@memoflow/time';
import type { Result } from '@memoflow/transport-contracts/result';
import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import { ownerResult } from './local-agent-tools-domains';
import type { DesktopLocalAgentToolsDomains } from './local-agent-tools-domains';
import type { LocalAgentOwnerReadPorts } from './local-agent-tools-read-ports';
import type { IDesktopNativePanelBridge } from './desktop-native-panel-bridge';

export interface OwnerMutationAuthority {
  connectionId: string;
  goalWriteAllowed: boolean;
  authorize(tx: IElectronDatabaseTransaction): Promise<void>;
}

export interface LocalAgentWritePortsOptions {
  readonly db: IElectronDatabase;
  readonly time: UserTimeContextPort;
  readonly domains: DesktopLocalAgentToolsDomains | undefined;
  readonly reads: LocalAgentOwnerReadPorts;
  readonly context: LocalToolContext;
  readonly panelBridge?: IDesktopNativePanelBridge;
}

export interface LocalAgentWritePorts {
  readonly writes: GatewayWritePort;
  readonly writeAuthority: GatewayWriteAuthority;
  readonly goalWrites: ReturnType<typeof createGoalPowerSyncAgentMutations>;
  readonly taskWrites: ReturnType<typeof createTaskPowerSyncAgentMutations>;
  readonly routineWrites: ReturnType<typeof createRoutinePowerSyncAgentMutations>;
  readonly mutationAuthority: (
    scope: 'goals:write' | 'tasks:write' | 'routines:write',
  ) => OwnerMutationAuthority;
  readonly goalCreationAuthority: () => OwnerMutationAuthority & {
    assertCreateAllowed(goal: unknown): void;
  };
  readonly notificationTransition: (
    authority: GatewayWriteAuthority,
    invoke: () => Promise<Result<unknown>>,
  ) => Promise<ReturnType<typeof projectNotificationFact>>;
  readonly scheduleWrite: (
    authority: GatewayWriteAuthority,
    invoke: () => Promise<Result<unknown>>,
  ) => Promise<unknown>;
}

export function createLocalAgentWritePorts(
  options: LocalAgentWritePortsOptions,
): LocalAgentWritePorts {
  const { db, time, domains, reads, context } = options;
  const panels = options.panelBridge;
  const goalWrites = createGoalPowerSyncAgentMutations(db);
  const taskWrites = createTaskPowerSyncAgentMutations(
    db,
    time,
    createGoalPowerSyncMeasurementReader,
  );
  const routineWrites = createRoutinePowerSyncAgentMutations(db);
  const { notificationInbox, scheduleEventApi, relationVisibility } = reads;

  // The bridge revalidates the connection revision and the tool's write scope
  // inside every owner transaction; a port must never bypass it.
  const mutationAuthority = (
    scope: 'goals:write' | 'tasks:write' | 'routines:write',
  ): OwnerMutationAuthority => ({
    connectionId: context.connectionId,
    goalWriteAllowed: context.writeScopes.includes('goals:write'),
    authorize: (tx) => context.authorize(scope, tx),
  });
  // The same native-run policy covers direct writes, draft creation and
  // application. Apply evaluates the stored Goal in its owner transaction.
  const goalCreationAuthority = () => ({
    ...mutationAuthority('goals:write'),
    assertCreateAllowed(goal: unknown) {
      if (context.origin !== 'run') return;
      assertGoalIntentCanCommit(context.goalIntent ?? JSON.stringify(goal));
      if (panels) assertGoalDirectWriteAllowed(context.goalIntent);
    },
  });
  // Notification lifecycle calls have no owner transaction boundary in the
  // desktop module, so the connection revision and write scope are
  // revalidated immediately before each owner call.
  const notificationTransition = async (
    authority: GatewayWriteAuthority,
    invoke: () => Promise<Result<unknown>>,
  ) => {
    if (!authority.scopes.includes('notifications:write')) throw new GatewayReadError('FORBIDDEN');
    await context.authorize('notifications:write');
    return projectNotificationFact(ownerResult(await invoke()));
  };
  // Calendar writes have the same shape: the connection revision and
  // `schedules:write` are revalidated immediately before the owner call.
  const scheduleWrite = async (
    authority: GatewayWriteAuthority,
    invoke: () => Promise<Result<unknown>>,
  ) => {
    if (!authority.scopes.includes('schedules:write')) throw new GatewayReadError('FORBIDDEN');
    await context.authorize('schedules:write');
    return ownerResult(await invoke());
  };
  const scheduleReceipt = (dto: unknown) => {
    const row = dto as Record<string, unknown>;
    return ScheduleWriteReceiptSchema.parse({
      id: String(row.id),
      version: row.version,
      updatedAt: row.updatedAt,
    });
  };
  const writes: GatewayWritePort = {
    ...(domains?.relations
      ? {
          ...(domains.bindKnowledgeNote
            ? {
                knowledgeEnsureIdentity: async (raw: unknown) => {
                  await context.authorize('knowledge:write');
                  const { candidate } = BindGoalKnowledgeNoteReqSchema.pick({
                    candidate: true,
                  }).parse(raw);
                  const { knowledgeDocument } =
                    await domains.bindKnowledgeNote!.ensureIdentity(candidate);
                  return { type: 'note' as const, id: knowledgeDocument.documentId };
                },
              }
            : {}),
          relationCreate: async (raw, cx) =>
            domains.relations!.service.add(
              cx.identityId,
              await assertRelationWriteVisible(raw, cx, relationVisibility),
            ),
          relationDelete: async (raw, cx) => ({
            removed: await domains.relations!.service.removeExact(
              cx.identityId,
              await assertRelationWriteVisible(raw, cx, relationVisibility),
            ),
          }),
        }
      : {}),
    goalCreate(input, cx) {
      return goalWrites.create(GatewayGoalCreateSchema.parse(input), cx, goalCreationAuthority());
    },
    goalUpdate(input, cx) {
      return goalWrites.update(
        GatewayGoalUpdateSchema.parse(input),
        cx,
        mutationAuthority('goals:write'),
      );
    },
    keyResultCreate(input, cx) {
      return goalWrites.createKeyResult(
        GatewayKeyResultCreateSchema.parse(input),
        cx,
        mutationAuthority('goals:write'),
      );
    },
    keyResultUpdate(input, cx) {
      return goalWrites.updateKeyResult(
        GatewayKeyResultUpdateSchema.parse(input),
        cx,
        mutationAuthority('goals:write'),
      );
    },
    taskCreate(input, cx) {
      const parsed = GatewayTaskCreateSchema.parse(input);
      if (parsed.plan.goalBinding && !context.writeScopes.includes('goals:write'))
        throw new GatewayReadError('FORBIDDEN');
      return taskWrites.create(parsed, cx, mutationAuthority('tasks:write'));
    },
    taskUpdate(input, cx) {
      const parsed = GatewayTaskUpdateSchema.parse(input);
      if (parsed.changes.goalBinding !== undefined && !context.writeScopes.includes('goals:write'))
        throw new GatewayReadError('FORBIDDEN');
      return taskWrites.update(parsed, cx, mutationAuthority('tasks:write'));
    },
    taskComplete(input, cx) {
      return taskWrites.complete(
        GatewayTaskCompleteSchema.parse(input),
        cx,
        mutationAuthority('tasks:write'),
      );
    },
    routineCreate(input, cx) {
      return routineWrites.create(
        GatewayRoutineCreateSchema.parse(input),
        cx,
        mutationAuthority('routines:write'),
      );
    },
    routineUpdate(input, cx) {
      return routineWrites.update(
        GatewayRoutineUpdateSchema.parse(input),
        cx,
        mutationAuthority('routines:write'),
      );
    },
    // Permanent deletion always needs a fresh user approval. External
    // persistent-token clients have no interactive approval channel, so
    // do not advertise an operation they can never safely complete.
    routineDelete:
      context.origin === 'client'
        ? undefined
        : (input, cx) =>
            routineWrites.delete(
              GatewayRoutineDeleteSchema.parse(input),
              cx,
              mutationAuthority('routines:write'),
            ),
    routinePause(input, cx) {
      return routineWrites.pause(
        GatewayRoutinePauseSchema.parse(input),
        cx,
        mutationAuthority('routines:write'),
      );
    },
    routineOverride(input, cx) {
      return routineWrites.override(
        GatewayRoutineOverrideSchema.parse(input),
        cx,
        mutationAuthority('routines:write'),
      );
    },
    notificationMarkRead: notificationInbox
      ? async (input, cx, authority) => {
          const { id } = NotificationMarkReadInputSchema.parse(input);
          const fact = await notificationTransition(authority, () =>
            notificationInbox.markAsRead(id, cx.identityId),
          );
          return NotificationMarkReadOutputSchema.parse({
            id: fact.id,
            isRead: fact.isRead,
            readAt: fact.readAt,
            version: fact.version,
            updatedAt: fact.updatedAt,
          });
        }
      : undefined,
    notificationMarkUnread: notificationInbox
      ? async (input, cx, authority) => {
          const { id } = NotificationMarkUnreadInputSchema.parse(input);
          const fact = await notificationTransition(authority, () =>
            notificationInbox.markAsUnread(id, cx.identityId),
          );
          return NotificationMarkUnreadOutputSchema.parse({
            id: fact.id,
            isRead: fact.isRead,
            readAt: fact.readAt,
            version: fact.version,
            updatedAt: fact.updatedAt,
          });
        }
      : undefined,
    notificationPreferencesUpdate: notificationInbox
      ? async (input, cx, authority) => {
          const patch = NotificationPreferencesInputSchema.parse(input);
          if (!authority.scopes.includes('notifications:write'))
            throw new GatewayReadError('FORBIDDEN');
          await context.authorize('notifications:write');
          return NotificationPreferencesOutputSchema.parse(
            projectNotificationPreferences(
              ownerResult(await notificationInbox.updatePreferences(patch, cx.identityId)),
            ),
          );
        }
      : undefined,
    scheduleCreate: scheduleEventApi
      ? async (input, cx, authority) => {
          const parsed = ScheduleCreateInputSchema.parse(input);
          return scheduleReceipt(
            await scheduleWrite(authority, () => scheduleEventApi.createEvent(parsed, cx)),
          );
        }
      : undefined,
    scheduleUpdate: scheduleEventApi
      ? async (input, cx, authority) => {
          const parsed = ScheduleUpdateInputSchema.parse(input);
          return scheduleReceipt(
            await scheduleWrite(authority, () =>
              scheduleEventApi.updateEvent(
                parsed.id,
                { ...parsed.changes, expectedVersion: parsed.expectedVersion },
                cx,
              ),
            ),
          );
        }
      : undefined,
    scheduleReschedule: scheduleEventApi
      ? async (input, cx, authority) => {
          const parsed = ScheduleRescheduleInputSchema.parse(input);
          const dto = await scheduleWrite(authority, () =>
            scheduleEventApi.updateEvent(
              parsed.id,
              { range: parsed.range, expectedVersion: parsed.expectedVersion },
              cx,
            ),
          );
          const receipt = scheduleReceipt(dto);
          return ScheduleRescheduleReceiptSchema.parse({
            ...receipt,
            range: (dto as Record<string, unknown>).range,
          });
        }
      : undefined,
    // Permanent deletion needs a fresh user approval every time. External
    // persistent-token clients have no interactive approval channel, so the
    // tool is not advertised to them at all.
    scheduleDelete:
      scheduleEventApi && context.origin !== 'client'
        ? async (input, cx, authority) => {
            const parsed = ScheduleDeleteInputSchema.parse(input);
            await scheduleWrite(authority, () =>
              scheduleEventApi.deleteEvent(parsed.id, cx, parsed.expectedVersion),
            );
            return ScheduleDeleteReceiptSchema.parse({ id: parsed.id, deleted: true });
          }
        : undefined,
  };
  const writeAuthority: GatewayWriteAuthority = {
    connectionId: context.connectionId,
    credentialType: 'pat',
    scopes: context.writeScopes,
    // The local gate revalidates the tool scope and connection revision
    // inside every owner transaction (mutationAuthority); this shared
    // shape only needs to refuse a revoked grant.
    authorize: () => context.authorize('read'),
  };
  return {
    writes,
    writeAuthority,
    goalWrites,
    taskWrites,
    routineWrites,
    mutationAuthority,
    goalCreationAuthority,
    notificationTransition,
    scheduleWrite,
  };
}

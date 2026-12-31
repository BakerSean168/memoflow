import type { T3BusinessCaller, T3BusinessTools } from './t3-business-tools';
import { profileBusinessTools } from './t3-profile';
/**
 * Profile business-module composition.
 * 按 Profile 的业务模块装配。
 *
 * Extracted from `main.ts` as part of #1677 Phase 3 (desktop main split). This
 * module owns everything that happens *per Profile activation*: it builds the
 * Profile's business modules (account, sync status, setting, notification,
 * routine, schedule, goal, task, label, relation, vault, capabilities,
 * plugins), wires them onto the injected `ElectronBootstrapper`, and keeps the
 * shell-scoped active-runtime pointers in sync.
 *
 * 本模块由 #1677 Phase 3（desktop main 拆解）从 `main.ts` 抽出，负责 Profile
 * 激活期的一切：装配该 Profile 的业务模块（账号、同步状态、设置、通知、例程、
 * 调度、目标、任务、标签、关系、本地库、能力、插件），注入 `ElectronBootstrapper`
 * 并同步 shell 作用域的活动运行指针。
 *
 * Behavior is identical to the original inline `registerBusinessModules`:
 * startup order, module set and registration order are unchanged.
 *
 * @module runtime/profile-composition
 */

import path from 'node:path';
import { app, nativeImage, shell } from 'electron';
import { NotificationChannelType } from '@memoflow/notification-contracts';
import { ProfileAvatarStore } from '../profile/profile-avatar-store';
import {
  PowerSyncTaskBindingReadPort,
  TaskActivityReadService,
  TaskWorkspaceQueryService,
} from '@memoflow/task';
import { GetTaskDashboardUseCase } from '@memoflow/task/analytics';
import {
  createGoalTaskProgressPowerSyncHandler,
  GoalActivityReadService,
  GoalWorkspaceQueryService,
} from '@memoflow/goal';
import { createTaskReminderScheduledHandlerRegistration } from '@memoflow/task/schedule-execution';
import { createTaskPowerSyncScheduleProjectionSource } from '@memoflow/task/schedule-projection';
import { createScheduleOrchestrationModule } from '@memoflow/schedule-orchestration';
import { createGoalPowerSyncReminderFireHandler } from '@memoflow/goal/schedule-execution';
import { createGoalPowerSyncScheduleProjectionSource } from '@memoflow/goal/schedule-projection';
import {
  createLocalVaultRuntime,
  createElectronLocalVaultPlatform,
  LocalVaultRuntimeError,
} from '@memoflow/repository/electron';
import {
  createSchedulePowerSyncRepositories,
  ScheduleActivityReadService,
} from '@memoflow/schedule';
import { createSchedulerPowerSyncRepositories } from '@memoflow/scheduler';
import {
  LabelService,
  PowerSyncLabelRepository,
  createLabelPortableCapability,
} from '@memoflow/label';
import {
  GoalKnowledgeService,
  KnowledgeSubjectLinkService,
  TaskKnowledgeService,
  PowerSyncRelationRepository,
  PowerSyncGoalRelationCleanupCapability,
  RelationService,
} from '@memoflow/relation';
import { createGoalKnowledgeElectronModule } from '../modules/relation/relation.electron-module';
import { BindGoalKnowledgeNoteService } from '../modules/relation/bind-goal-knowledge-note';
import { LocalVaultKnowledgeDocumentRefResolver } from '../modules/relation/local-vault-knowledge-document-ref.resolver';
import { LocalVaultKnowledgeWorkspaceResolver } from '../modules/relation/local-vault-knowledge-workspace.resolver';
import { createGoalWorkspaceElectronModule } from '../modules/goal/goal-workspace.electron-module';
import { createTaskWorkspaceElectronModule } from '../modules/task/task-workspace.electron-module';
import { createSystemClock } from '@memoflow/time';
import { createLabelElectronModule } from '../modules/label/label.electron-module';
import { composeGoal } from './compose-goal';
import { composeTask } from './compose-task';
import { composeAccount } from './compose-account';
import { composeNotification } from './compose-notification';
import { composeRoutine } from './compose-routine';
import { registerRoutineNotificationOwnerCommands } from '@memoflow/routine';
import { createRoutineConfigurationElectronModule } from '../modules/routine/configuration.electron-module';
import { PowerSyncProtocolSessionStore } from '@memoflow/routine/server';
import { createProtocolSessionRuntime } from '@memoflow/routine/routine-runtime';
import {
  createFocusWindowController,
  createFocusWindowElectronModule,
  createInterventionWindowController,
  createInterventionWindowElectronModule,
  ElectronFocusTaskbarAdapter,
  ElectronFocusWindowHost,
  ElectronInterventionWindowHost,
  type FocusWindowController,
  type InterventionWindowController,
} from '../modules/routine';
import type { ElectronBootstrapper } from '../bootstrap';
import { composeSchedule } from './compose-schedule';
import { composeSetting } from './compose-setting';
import { composeDataPortability } from './compose-data-portability';
import { composeAI } from './compose-ai';
import { composePlugins } from './compose-plugins';
import { createLazyResource } from './lazy-resource';
import { startupDiagnostics } from '../utils/startup-diagnostics';
import type { IElectronModule } from '@memoflow/desktop-contracts';
import { getProfilePartition } from '../profile/profile-partition';
import { createElectronPluginUiHost } from '../plugins/plugin-ui-electron';
import { PluginRegistry } from '../plugins/plugin-registry';
import { PluginSelectionStore } from '../plugins/plugin-selection-store';
import { PluginLocalToolProviderRegistry } from '../plugins/plugin-local-tool-provider';
import { PluginToolRegistry } from '../plugins/plugin-tool-registry';
import { composeRepository } from './compose-repository';
import { DesktopAnalyticsReadAdapter } from '../modules/ai/desktop-analytics-read.adapter';
import { createAccessPermissionsElectronModule } from '../profile/access-permissions.electron-module';
import { LocalExternalBusinessAccessSwitch } from '../security/access-settings';
import { DesktopActivityAIReadAdapter } from '../modules/ai/desktop-activity-read.adapter';
import { DesktopPlannerAIReadAdapter } from '../modules/ai/planner-read.adapter';
import { DesktopNotificationAIReadAdapter } from '../modules/ai/notification-read.adapter';
import { DesktopKnowledgeNotePersistenceAdapter } from '../modules/ai/desktop-knowledge-note-persistence.adapter';
import { DesktopKnowledgeSourceAdapter } from '../modules/ai/desktop-knowledge-source.adapter';
import { bindLocalLabelReadPort } from '../modules/ai/label-read.adapter';
import { getApiBaseUrl } from '../utils/api-config';
import { createLogger } from '@memoflow/utils/logger';
import {
  AccountViewSchema,
  type AccountAvatarContent,
  type AccountAvatarMeta,
  type AccountAvatarUploadResult,
  type AccountClosureReceiptDTO,
  type UploadAccountAvatarReq,
} from '@memoflow/account-contracts';
import { createRuntimeOwnership } from '@memoflow/shared-primitives';
import { ok, ResultErrorException } from '@memoflow/transport-contracts/result';
import { toGoalReference, toKeyResultReference } from '@memoflow/goal-contracts';
import type { ProfilePathResolver } from '../paths';
import { createDesktopSyncStatusModule } from '../sync/desktop-sync-status';
import {
  getCurrentSyncHealth,
  refreshSyncHealth,
  subscribeSyncHealth,
} from '../database/powersync';
import type { DesktopMainRuntime } from '../desktop-main-runtime';
import type { PowerSyncDatabase } from '@powersync/node';

const logger = createLogger('DesktopMain');

type StartStopRuntime = { start: () => void; stop: () => void };

/**
 * Per-Profile runtime pointers owned by the shell; populated when a Profile's
 * business modules are registered and cleared on deactivation.
 * shell 作用域的活动运行指针：Profile 业务模块注册时写入，停用激活时清空。
 */
export interface ActiveProfileRuntimeSlot {
  focusWindowController: FocusWindowController | null;
  interventionWindowController: InterventionWindowController | null;
  reminderActivityRuntime: StartStopRuntime | null;
  reminderElapsedRuntime: StartStopRuntime | null;
  reminderUsageRuntime: StartStopRuntime | null;
  reminderDurableLocalRuntime: ReturnType<typeof composeRoutine>['durableLocalRuntime'] | null;
  reminderOccurrenceFlush: (() => Promise<void>) | null;
  /** Per-Profile immediate profile-sync flush after cloud session restore. */
  profileSyncFlushers: Map<string, () => Promise<boolean>>;
}

/** Creates an empty active-profile runtime slot. 创建空的活动 Profile 运行槽。 */
export function createActiveProfileRuntimeSlot(): ActiveProfileRuntimeSlot {
  return {
    focusWindowController: null,
    interventionWindowController: null,
    reminderActivityRuntime: null,
    reminderElapsedRuntime: null,
    reminderUsageRuntime: null,
    reminderDurableLocalRuntime: null,
    reminderOccurrenceFlush: null,
    profileSyncFlushers: new Map<string, () => Promise<boolean>>(),
  };
}

/** Dependencies supplied by the shell runtime to the profile composition. */
export interface ProfileBusinessCompositionDependencies {
  readonly bootstrapper: ElectronBootstrapper;
  readonly db: PowerSyncDatabase;
  readonly profilePaths: ProfilePathResolver;
  readonly getCloudAccessToken: () => Promise<string | null>;
  readonly closeCurrentCloudConnection: () => Promise<void>;
  readonly restoreCloudConnection: () => Promise<void>;
  /** The DesktopMainRuntime accessor (may be null before shell init). */
  readonly getMainRuntime: () => DesktopMainRuntime | null;
  readonly maintenanceChecks: WeakMap<PowerSyncDatabase, () => boolean>;
  readonly active: ActiveProfileRuntimeSlot;
}

/**
 * Register all business modules on a bootstrapper for the active profile.
 * Called by DesktopProfileRuntimeManager during profile activation.
 */
export async function registerBusinessModules(
  deps: ProfileBusinessCompositionDependencies,
): Promise<void> {
  const {
    bootstrapper,
    db,
    profilePaths,
    getCloudAccessToken,
    closeCurrentCloudConnection,
    restoreCloudConnection,
    getMainRuntime,
    maintenanceChecks,
    active,
  } = deps;
  const mainRuntime = getMainRuntime;
  const startTime = performance.now();

  // R0-1：runtime ownership —— 明确"哪个宿主在运行、当前进程是谁"。
  // Desktop 是本地 scheduler 宿主（schedule.runtime 的内存队列），
  // 与 cloud API 分开记录，供双宿主对账。
  const ownership = createRuntimeOwnership('desktop-local', undefined, () => new Date());
  logger.info('[runtime-ownership] Desktop host ownership', ownership);

  const profileIdentityId = mainRuntime()?.profileRuntimeManager.getCurrentIdentityId();
  if (!profileIdentityId) {
    throw new Error(
      'Reminder local Routine runtime requires an active or prepared profile identity',
    );
  }

  // Local Vault routes `openInObsidian` through the single registry-owned
  // ExternalEditorPort (CapabilityRegistry gates degradation), not through a
  // second Electron `shell` provider. The port is resolved lazily at use-time:
  // business modules compose before the CapabilityRegistry exists, but
  // `openInObsidian` only runs on a later IPC gesture, by which time the
  // registry is bound. Directory selection stays Electron's native dialog.
  //
  // An unavailable capability rejects explicitly (bounded, with no local path
  // or URI leaked) so the existing IPC error boundary reports the failure
  // instead of a caller silently believing the vault was opened.
  const localVaultPlatform = createElectronLocalVaultPlatform({
    openExternal: (uri): Promise<void> => {
      void uri;
      const editor = mainRuntime()?.externalEditor;
      if (!editor) {
        // Bounded, explicit rejection (no local path or URI leaked) that the
        // existing Local Vault IPC error boundary maps to a failure result.
        return Promise.reject(
          new LocalVaultRuntimeError('INTERNAL_ERROR', 'External editor capability is unavailable'),
        );
      }
      return editor.openExternal(uri);
    },
  });
  const localVaultRuntime = createLocalVaultRuntime({
    bindingFilePath: profilePaths.localVaultBindingPath,
    writeLedgerFilePath: profilePaths.localVaultWriteLedgerPath,
    noteCollectionSettingsFilePath: profilePaths.localVaultNoteCollectionSettingsPath,
    localProfileId: profilePaths.profileId,
    platform: localVaultPlatform,
  });

  // Step D：宿主 runtime 负责 feature 装配。通知/提醒 composer 先于 schedule
  // 编排（编排消费它们返回的 source/notification ports），schedule 采用两阶段
  // 装配（单一 PowerSync Scheduler invocation 集合，不建第二套 worker truth）。
  // 1. Raw schedule ingredient set — the ONE two-phase schedule repository set.
  //    原始 schedule 原料集合 —— 唯一的、两阶段的 schedule 仓储集合。
  const calendarRepositorySet = createSchedulePowerSyncRepositories(db);
  const schedulerRepositorySet = createSchedulerPowerSyncRepositories(db);

  // 2. Notification/reminder composers FIRST — schedule orchestration consumes
  //    their returned source/notification ports. Desktop channel capabilities are
  //    explicit (InApp + Desktop) so no package default decides host policy.
  //    先组装通知/提醒 composer —— schedule 编排消费它们返回的 source/notification
  //    ports。桌面 channel capabilities 显式声明（InApp + Desktop），杜绝包默认值
  //    替宿主决定策略。
  const settingElectronModule = composeSetting({ db });
  const notificationComposed = composeNotification({
    db,
    userTimeContextPort: settingElectronModule.userTimeContextPort,
    desktopRenderer: (dto, context) => {
      const renderer = mainRuntime()?.notification;
      if (!renderer) return false;
      const payload = dto as Record<string, unknown>;
      const delivery = context as { identityId?: string; deliveryId?: string } | undefined;
      if (
        !delivery?.identityId ||
        delivery.identityId !== mainRuntime()?.profileRuntimeManager.getCurrentIdentityId()
      ) {
        return false;
      }
      return renderer.show({
        title: String(payload.title ?? 'Notification'),
        body: String(payload.content ?? ''),
        data: {
          notificationId: payload.id,
          workflowKey: payload.workflowKey,
          isRead: payload.isRead,
          readAt: payload.readAt,
          deliveryId: delivery?.deliveryId,
          identityId: payload.identityId,
          notificationType: payload.type,
          notificationCategory: payload.category,
          navigationIntent: payload.navigationIntent,
          actions: payload.actions,
        },
      });
    },
    channelCapabilities: [
      { channelType: 'InApp', status: 'available' },
      { channelType: 'Desktop', status: 'available' },
    ],
  });
  const routineComposed = composeRoutine({
    db,
    identityId: profileIdentityId,
    notificationRequestedWriter: notificationComposed.requestedWriter,
    onRoutineDeleted: ({ identityId }) =>
      notificationComposed.inbox.withdrawOrphanedNotifications(identityId),
  });
  registerRoutineNotificationOwnerCommands(
    notificationComposed.ownerCommandRegistry,
    routineComposed.routineCommandPort,
    routineComposed.notificationAttentionReader,
  );
  const routineConfigurationElectronModule = createRoutineConfigurationElectronModule({
    commandPort: routineComposed.routineCommandPort,
    queryPort: routineComposed.routineQueryPort,
    afterMutation: routineComposed.refreshLocalRoutineRegistrations,
  });
  // Project the durable vNext Routine snapshot before sensors start so the first
  // activity transition cannot race ahead of registration. ROUTINE-5301 can
  // reuse the same refresh seam after configuration mutations.
  await routineComposed.refreshLocalRoutineRegistrations();
  // Activity truth is a per-profile runtime. Start the sensor before the
  // accumulator so no idle/resume transition is lost during activation.
  routineComposed.activityRuntime.start();
  routineComposed.elapsedRuntime.start();
  routineComposed.activeUsageRuntime.start();
  routineComposed.durableLocalRuntime?.start();
  active.reminderActivityRuntime = routineComposed.activityRuntime;
  active.reminderElapsedRuntime = routineComposed.elapsedRuntime;
  active.reminderUsageRuntime = routineComposed.activeUsageRuntime;
  active.reminderDurableLocalRuntime = routineComposed.durableLocalRuntime;
  active.reminderOccurrenceFlush = routineComposed.flushRoutineOccurrencePersistence;

  // Routine InterventionWindow is a Main Process projection over the per-profile
  // InterventionRuntime returned by the Reminder composition root. It owns only
  // one low-intrusion BrowserWindow; occurrence truth remains in the runtime.
  const interventionWindowHost = new ElectronInterventionWindowHost();
  const interventionWindowController = createInterventionWindowController({
    runtime: routineComposed.interventionRuntime,
    host: interventionWindowHost,
    onCommand: async ({ commandId, snapshot, command, at }) => {
      await routineComposed.routineCommandPort.respondToOccurrence({
        commandId,
        identityId: snapshot.identityId,
        routineId: snapshot.routineId,
        occurrenceKey: snapshot.occurrenceKey,
        action: command.action,
        snoozeDurationMs: command.action === 'snooze' ? command.durationMs : undefined,
        metadata: { surface: 'InterventionWindow' },
        at,
      });
      // Elapsed/ActiveUsage lane re-arming is owned by the Routine command
      // seam (onOccurrenceResponded), shared with the desktop popup and in-app
      // notification paths. Do not mark satisfied a second time here.
      if (command.action === 'snooze') {
        // Reload the durable override into runtime gates. The composer preserves
        // the current accumulator snapshot across this refresh.
        await routineComposed.refreshLocalRoutineRegistrations();
      }
    },
  });
  const interventionWindowElectronModule = createInterventionWindowElectronModule(
    interventionWindowController,
  );
  active.interventionWindowController = interventionWindowController;

  // Routine FocusWindow is a Main Process projection over the durable ProtocolSession.
  // Closing/hiding the window never owns session termination; all state commands go
  // through ProtocolSessionRuntime and its optimistic-versioned PowerSync store.
  const protocolSessionStore = new PowerSyncProtocolSessionStore(db);
  const protocolSessionRuntime = createProtocolSessionRuntime({
    store: protocolSessionStore,
    protocolBreakCreditRuntime: routineComposed.protocolBreakCreditRuntime,
  });
  const focusWindowHost = new ElectronFocusWindowHost();
  const focusWindowController = createFocusWindowController({
    store: protocolSessionStore,
    runtime: protocolSessionRuntime,
    host: focusWindowHost,
    taskbar: new ElectronFocusTaskbarAdapter(() => focusWindowHost.browserWindow),
  });
  const focusWindowElectronModule = createFocusWindowElectronModule(focusWindowController);
  active.focusWindowController = focusWindowController;

  // 3. Schedule orchestration using the single schedule-task repository, then the
  //    two-phase schedule composer. The runtime controller is the ONLY schedule
  //    start/stop owner in the desktop lane (replaces the retired schedule
  //    runtime package globals).
  //    schedule 编排使用同一个 schedule-task 仓储，随后进行两阶段 schedule 组装。
  //    runtime controller 是桌面 lane 中 schedule 启停的唯一所有者（取代已退役的
  //    schedule runtime 包级全局）。
  // Routine no longer takes a cloud Scheduler lane (routine-local slice 6):
  // Desktop generates durable Routine reminders locally, never through
  // Scheduler projection, repair or execution.
  const scheduleOrchestrationModule = createScheduleOrchestrationModule({
    scheduler: {
      invocationRepository: schedulerRepositorySet.scheduledInvocationRepository,
    },
    taskProjection: {
      source: createTaskPowerSyncScheduleProjectionSource(
        db,
        settingElectronModule.userTimeContextPort,
      ),
    },
    goalProjection: {
      source: createGoalPowerSyncScheduleProjectionSource(
        db,
        settingElectronModule.userTimeContextPort,
      ),
    },
  });
  scheduleOrchestrationModule.handlerRegistry.register(
    createGoalPowerSyncReminderFireHandler(
      db,
      notificationComposed.requestedWriter,
      NotificationChannelType.Desktop,
    ),
  );
  const scheduleComposed = composeSchedule({
    calendarRepositories: calendarRepositorySet,
    schedulerRepositories: schedulerRepositorySet,
    handlerRegistry: scheduleOrchestrationModule.handlerRegistry,
    // Account profiles keep their cloud executor while offline or refreshing auth.
    // Token availability must never transfer ownership of replicated cloud work.
    hasCloudExecutor: async () => {
      const profile = await mainRuntime()?.profileRuntimeManager.getActiveProfileDescriptor();
      // Unknown ownership fails closed until profile activation finishes.
      return profile?.profileKind !== 'local';
    },
    shouldExecuteIdentity: (candidateIdentityId) => {
      const identityId = mainRuntime()?.profileRuntimeManager.getCurrentIdentityId() ?? null;
      return identityId !== null && candidateIdentityId === identityId;
    },
  });

  // 4. Goal/task composers provide the owner-bound reads consumed by AI.
  const taskComposed = composeTask({
    db,
    runtimeContributions: scheduleOrchestrationModule.projectionRuntime,
    goalProgressHandler: createGoalTaskProgressPowerSyncHandler(db),
    userTimeContextPort: settingElectronModule.userTimeContextPort,
    onTaskDeleted: ({ identityId }) =>
      notificationComposed.inbox.withdrawOrphanedNotifications(identityId),
    goalReadPort: {
      getKeyResultMeasurementContext: (goalId, keyResultId, identityId) =>
        goalComposed.applicationPort.getKeyResultMeasurementContext(
          goalId,
          keyResultId,
          identityId,
        ),
    },
  });
  notificationComposed.ownerCommandRegistry.registerAttentionReader(
    'task.reminder',
    taskComposed.notificationAttentionReader,
  );
  // Register the Task reminder fire handler so scheduled `task.reminder` work
  // (e.g. a one-time task + relative reminder) is executed by the registry-based
  // source executor. Desktop enqueues the durable NotificationRequested envelope
  // into the shared outbox consumed by the notification durable runtime.
  scheduleOrchestrationModule.handlerRegistry.register(
    createTaskReminderScheduledHandlerRegistration({
      deliveryChannel: NotificationChannelType.Desktop,
      taskOccurrenceRepository: taskComposed.repositories.taskOccurrenceRepository,
      taskPlanRepository: taskComposed.repositories.taskPlanRepository,
      notificationRequestedWriter: notificationComposed.repositories.requestedWriter,
    }),
  );
  const taskElectronModule = taskComposed.module;

  const taskGoalContextReadPort = new PowerSyncTaskBindingReadPort(
    db,
    settingElectronModule.userTimeContextPort,
  );
  const relationRepository = new PowerSyncRelationRepository(db);
  // One owner service shared by AI and the plugin capability facade.
  const relationService = new RelationService(relationRepository);
  const localVaultKnowledgeRefResolver = new LocalVaultKnowledgeDocumentRefResolver(
    localVaultRuntime,
  );
  const goalKnowledgeService = new GoalKnowledgeService(
    relationRepository,
    localVaultKnowledgeRefResolver,
  );
  const taskKnowledgeService = new TaskKnowledgeService(relationRepository);
  const goalComposed = composeGoal({
    db,
    taskBindingReadPort: taskGoalContextReadPort,
    userTimeContextPort: settingElectronModule.userTimeContextPort,
    relationCleanupFactory: (tx) => new PowerSyncGoalRelationCleanupCapability(tx),
    onGoalDeleted: ({ identityId }) =>
      notificationComposed.inbox.withdrawOrphanedNotifications(identityId),
  });
  notificationComposed.ownerCommandRegistry.registerAttentionReader(
    'goal.reminder',
    goalComposed.notificationAttentionReader,
  );
  const knowledgeSubjectLinkService = new KnowledgeSubjectLinkService(
    relationRepository,
    localVaultKnowledgeRefResolver,
    {
      // A Goal outside this identity reads as NOT_FOUND, which is exactly the
      // tombstone signal: deleted and not-visible are indistinguishable here.
      resolve: async (identityId, goalId) => {
        const goal = await goalComposed.applicationPort.getGoal(goalId, identityId, false);
        return goal.ok ? { title: goal.data.name } : null;
      },
    },
    {
      resolve: async (identityId, taskPlanId) => {
        const task = await taskComposed.repositories.taskPlanRepository.findByIdForIdentity(
          identityId,
          taskPlanId,
        );
        return task ? { title: task.title } : null;
      },
    },
  );
  const goalWorkspaceService = new GoalWorkspaceQueryService({
    goalRepository: goalComposed.repositories.goalRepository,
    goalRecordRepository: goalComposed.repositories.goalRecordRepository,
    taskContextReadPort: taskGoalContextReadPort,
    knowledgeRelationReadPort: goalKnowledgeService,
    knowledgeContextReadPort: new LocalVaultKnowledgeWorkspaceResolver(localVaultRuntime),
  });
  const taskWorkspaceService = new TaskWorkspaceQueryService({
    taskPlanRepository: taskComposed.repositories.taskPlanRepository,
    taskOccurrenceRepository: taskComposed.repositories.taskOccurrenceRepository,
    userTimeContextPort: settingElectronModule.userTimeContextPort,
    goalReadPort: {
      getGoalReference: async (goalId, keyResultId, identityId) => {
        const goal = await goalComposed.applicationPort.getGoal(goalId, identityId, true);
        if (!goal.ok) return goal;
        const boundKeyResult = keyResultId
          ? (goal.data.keyResults?.find((item) => String(item.id) === keyResultId) ?? null)
          : null;
        return ok({
          goal: toGoalReference(goal.data),
          keyResult: boundKeyResult ? toKeyResultReference(boundKeyResult) : null,
        });
      },
    },
    knowledgeRelationReadPort: taskKnowledgeService,
    knowledgeContextReadPort: new LocalVaultKnowledgeWorkspaceResolver(localVaultRuntime),
  });

  const labelService = new LabelService(new PowerSyncLabelRepository(db), {
    clock: createSystemClock(),
  });
  const labelElectronModule = createLabelElectronModule({ service: labelService });
  const bindGoalKnowledgeNoteService = new BindGoalKnowledgeNoteService({
    goals: {
      getGoal: (goalId, identityId) =>
        goalComposed.applicationPort.getGoal(goalId, identityId, false),
    },
    vault: localVaultRuntime,
    link: (identityId, request) => goalKnowledgeService.link(identityId, request),
  });
  const goalKnowledgeElectronModule = createGoalKnowledgeElectronModule({
    service: goalKnowledgeService,
    bindGoalKnowledgeNote: (identityId, request) =>
      bindGoalKnowledgeNoteService.bind(identityId, request),
    listKnowledgeSubjectLinks: (identityId, request) =>
      knowledgeSubjectLinkService.listForKnowledge(identityId, request),
  });
  const goalWorkspaceElectronModule = createGoalWorkspaceElectronModule({
    port: goalWorkspaceService,
  });
  const taskWorkspaceElectronModule = createTaskWorkspaceElectronModule({
    port: taskWorkspaceService,
  });

  const taskDashboardUseCase = new GetTaskDashboardUseCase(
    taskComposed.repositories.taskPlanRepository,
    taskComposed.repositories.taskOccurrenceRepository,
    settingElectronModule.userTimeContextPort,
  );
  const taskDashboardReadPort = {
    getDashboard: async (identityId: string) => {
      const result = await taskDashboardUseCase.execute(identityId);
      return result.ok ? result.data : undefined;
    },
  };
  const plannerReadPort = new DesktopPlannerAIReadAdapter(
    scheduleComposed.eventApi,
    taskComposed.applicationPort,
    settingElectronModule.userTimeContextPort,
  );
  const notificationReadPort = new DesktopNotificationAIReadAdapter(notificationComposed.inbox);
  const activityReadPort = new DesktopActivityAIReadAdapter({
    goalActivity: new GoalActivityReadService({
      goalRepository: goalComposed.repositories.goalRepository,
    }),
    taskActivity: new TaskActivityReadService({
      taskPlanRepository: taskComposed.repositories.taskPlanRepository,
      taskOccurrenceRepository: taskComposed.repositories.taskOccurrenceRepository,
    }),
    scheduleActivity: new ScheduleActivityReadService({
      scheduleRepository: scheduleComposed.repositories.scheduleRepository,
    }),
  });

  // Issue #859: cloud avatar transport. The access token never leaves main; the
  // renderer only receives the avatar data URL / metadata.
  const cloudAvatarRequest = async <T>(
    token: string,
    method: 'GET' | 'PUT',
    path: string,
    body?: unknown,
  ): Promise<T> => {
    const response = await fetch(`${getApiBaseUrl()}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const envelope = (await response.json().catch(() => null)) as {
      ok?: boolean;
      data?: T;
      error?: { message?: string };
    } | null;
    if (!response.ok || envelope?.ok !== true || envelope.data === undefined) {
      throw new ResultErrorException(
        '云端头像同步失败',
        'CLOUD_AVATAR_SYNC_FAILED',
        undefined,
        undefined,
        undefined,
        envelope?.error,
      );
    }
    return envelope.data;
  };

  // 5. Account/data-portability/setting/AI/repository with explicit instances.
  //    account/data-portability/setting/AI/repository 均以显式实例组装。
  const accountComposed = composeAccount({
    db,
    clock: createSystemClock(),
    userTimeContextPort: settingElectronModule.userTimeContextPort,
    cloudAvatar: {
      getProfileId: () => mainRuntime()?.profileRuntimeManager.getActiveProfileId() ?? null,
      getCloudAccountId: () =>
        mainRuntime()?.profileRuntimeManager.getActiveProfileDescriptorSync()?.cloudBinding
          ?.cloudAccountId ?? null,
      getCloudAccessToken,
      readMeta: (token) =>
        cloudAvatarRequest<AccountAvatarMeta>(token, 'GET', '/accounts/me/avatar/meta'),
      download: (token) =>
        cloudAvatarRequest<AccountAvatarContent>(token, 'GET', '/accounts/me/avatar'),
      upload: (token, request: UploadAccountAvatarReq) =>
        cloudAvatarRequest<AccountAvatarUploadResult>(token, 'PUT', '/accounts/me/avatar', request),
    },
    syncOptions: {
      getCloudAccountId: () => {
        const activeProfile = mainRuntime()?.profileRuntimeManager.getActiveProfileDescriptorSync();
        return activeProfile?.profileId === profilePaths.profileId
          ? (activeProfile.cloudBinding?.cloudAccountId ?? null)
          : null;
      },
      getCloudAccessToken,
      async updateLocalProfileMetadata(request) {
        // Nickname is the account-profile projection of the Profile display
        // name shown by the account block / profile tiles. Only cloud-bound
        // Profiles are touched here (local-account behaviour stays unchanged).
        // Best effort: the caller logs and ignores failures, so a registry
        // write cannot fail a committed profile save.
        if (request.nickname === undefined) return;
        const descriptor =
          mainRuntime()?.profileRuntimeManager.getActiveProfileDescriptorSync() ?? null;
        if (!descriptor?.cloudBinding || descriptor.profileId !== profilePaths.profileId) return;
        await mainRuntime()?.profileRuntimeManager.updateProfileDisplayName(
          descriptor.profileId,
          request.nickname,
        );
      },
      async pullCloudProfile(token) {
        const response = await fetch(`${getApiBaseUrl()}/accounts/me`, {
          method: 'GET',
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15_000),
        });
        const envelope = (await response.json().catch(() => null)) as {
          ok?: boolean;
          data?: unknown;
        } | null;
        if (!response.ok || envelope?.ok !== true) {
          throw new ResultErrorException(
            '云端账户资料读取失败',
            'REMOTE_SYNC_FAILED',
            undefined,
            undefined,
            response.status,
          );
        }
        return AccountViewSchema.parse(envelope.data).account;
      },
      async pushCloudProfile(token, request) {
        const response = await fetch(`${getApiBaseUrl()}/accounts/me`, {
          method: 'PUT',
          signal: AbortSignal.timeout(15_000),
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(request),
        });
        const envelope = (await response.json().catch(() => null)) as {
          ok?: boolean;
          error?: { message?: string };
        } | null;
        if (!response.ok || envelope?.ok !== true) {
          throw new ResultErrorException(
            '云端账户资料同步失败',
            'REMOTE_SYNC_FAILED',
            undefined,
            undefined,
            response.status,
            envelope?.error,
          );
        }
      },
      async closeCloudAccount(token, request) {
        const response = await fetch(`${getApiBaseUrl()}/accounts/me/close`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(request),
        });
        const envelope = (await response.json().catch(() => null)) as {
          ok?: boolean;
          data?: unknown;
          error?: { message?: string };
        } | null;
        if (!response.ok || envelope?.ok !== true) {
          throw new ResultErrorException(
            '云端账号关闭失败',
            'REMOTE_ACCOUNT_CLOSE_FAILED',
            undefined,
            undefined,
            undefined,
            envelope?.error,
          );
        }
        return envelope.data as AccountClosureReceiptDTO;
      },
      async markAccountClosing() {
        const identityId =
          mainRuntime()?.profileRuntimeManager.getActiveProfileDescriptorSync()?.cloudBinding
            ?.cloudAccountId;
        if (!identityId) {
          throw new Error('Cannot mark account closing: active profile has no cloud binding');
        }
        await db.execute(
          'INSERT OR IGNORE INTO account_closure_requested (identity_id, requested_at) VALUES (?, ?)',
          [identityId, Date.now()],
        );
      },
      async clearAccountClosingMarker(identityId: string) {
        await db.execute('DELETE FROM account_closure_requested WHERE identity_id = ?', [
          identityId,
        ]);
      },
      async afterCloudAccountClosed() {
        // NOTE: the closure-request marker is intentionally NOT cleared here.
        // Token/sync are revoked below, but the active local Profile runtime stays
        // alive — the marker keeps local new-work blocked until the cloud account
        // row syncs to a non-Active status (status check then covers it). It is
        // cleared only when the cloud close FAILS (close handler catch path).
        await closeCurrentCloudConnection();
      },
    },
  });

  if (accountComposed.flushProfileSync) {
    active.profileSyncFlushers.set(profilePaths.profileId, accountComposed.flushProfileSync);
  }
  const profileSync = accountComposed.profileSync;
  if (!profileSync) {
    throw new Error('Account profile sync bridge is required for the sync indicator');
  }
  const syncStatusModule = createDesktopSyncStatusModule({
    profile: {
      getState: () => profileSync.getState(),
      flush: () => profileSync.flush({ pull: true }),
      subscribe: (listener) => profileSync.subscribe(listener),
    },
    business: {
      getHealth: getCurrentSyncHealth,
      reconnect: restoreCloudConnection,
      // An unreadable upload queue rejects the refresh; the status read fails
      // explicitly instead of reporting an empty queue.
      refresh: async () => {
        await refreshSyncHealth();
      },
      subscribe: subscribeSyncHealth,
    },
  });

  const analyticsReadAdapter = new DesktopAnalyticsReadAdapter({
    goalApplicationPort: goalComposed.applicationPort,
    taskDashboardReadPort,
    plannerReadPort,
    notificationReadPort,
    activityReadPort,
    userTimeContextPort: settingElectronModule.userTimeContextPort,
  });

  const knowledgeNoteAdapter = new DesktopKnowledgeNotePersistenceAdapter(localVaultRuntime);
  const pluginRegistry = new PluginRegistry(db);
  // Live host selection for plugin `:selected` capabilities; the renderer
  // mirrors the composer references and the open business-panel object here.
  const pluginSelection = new PluginSelectionStore(profileIdentityId);
  const pluginTools = new PluginToolRegistry();
  // Host-owned local tool providers. This registry stays the explicit override
  // point; sidecar-backed providers are composed in `composePlugins` only for
  // installations whose manifest declares `sidecar`, so other plugins keep the
  // zero-tool behavior they had before the seam existed.
  const pluginLocalToolProviders = new PluginLocalToolProviderRegistry();
  const knowledge = new DesktopKnowledgeSourceAdapter(localVaultRuntime);
  const aiComposed = composeAI({
    db,
    contextRoot: path.join(profilePaths.storageDir, 'context'),
    analyticsReadPort: analyticsReadAdapter,
    onFirstUse: ({ name, durationMs }) =>
      startupDiagnostics.mark('feature-first-open', { feature: name, durationMs }),
  });
  // T3 business tools are only consumed when the T3 host opens (chat/settings/
  // mobile pairing). Keep the definitions and heavy schema imports off the
  // Profile activation path; first open initializes once and retries on failure.
  const businessToolsResource = createLazyResource<T3BusinessTools>({
    name: 't3-business-tools',
    create: async () => {
      const { createT3BusinessTools } = await import('./t3-business-tools');
      return createT3BusinessTools({
        db,
        knowledge,
        identityId: profileIdentityId,
        isActive: () => {
          const runtime = mainRuntime()?.profileRuntimeManager;
          return (
            runtime?.getActiveProfileId() === profilePaths.profileId &&
            runtime.getCurrentIdentityId() === profileIdentityId
          );
        },
        time: settingElectronModule.userTimeContextPort,
        schedules: scheduleComposed.eventApi,
        knowledgeNoteWrites: knowledgeNoteAdapter,
        bindKnowledgeNote: bindGoalKnowledgeNoteService,
        // Routine and Notification tools read and write through the very same
        // per-Profile owners this composition already owns: the live Routine query
        // projection (shared with the local Routine runtime) and the Notification
        // inbox (shared with the durable notification runtime and the renderer).
        // The owner identity still comes only from the caller binding.
        routineQuery: routineComposed.routineQueryPort,
        notifications: notificationComposed.inbox,
        // Labels are read through the same LabelService the Settings surface owns.
        labels: bindLocalLabelReadPort(labelService),
        // Cross-domain relation owner: the same service and Local Vault document
        // resolver back the hosted MCP `relation_neighbors` read, so a T3 call can
        // list a Goal/Task's linked notes only when both ends are owner-readable.
        relations: {
          service: relationService,
          knowledge: localVaultKnowledgeRefResolver,
        },
        // Whole-plan delete goes through the same Task owner the reads use. The
        // host fixes hard mode and forwards the read-time version so the owner
        // transaction rechecks it before deleting the plan and its occurrences.
        taskPlanDelete: (planId, identityId, expectedVersion) =>
          taskComposed.applicationPort.deleteTaskPlan(planId, identityId, false, expectedVersion),
        // Archived-Goal permanent delete keeps the same read-time version contract;
        // the owner rejects a Goal that is not archived and rechecks the version.
        goalDelete: (goalId, identityId, expectedVersion) =>
          goalComposed.applicationPort.permanentlyDeleteGoal(goalId, identityId, expectedVersion),
        // #1993: the Apps & Permissions "MCP service" switch. Read on every call
        // so turning it off blocks existing outside sessions immediately while
        // built-in T3 threads keep working.
        externalBusinessAllowed: () =>
          new LocalExternalBusinessAccessSwitch(db).isAllowed(profileIdentityId),
      });
    },
    onFirstUse: ({ name, durationMs }) =>
      startupDiagnostics.mark('feature-first-open', { feature: name, durationMs }),
  });
  let inFlight = 0;
  profileBusinessTools.set(db, {
    ensure: () => businessToolsResource.ensure(),
    async invoke(name: string, input: unknown, caller: T3BusinessCaller) {
      inFlight++;
      try {
        const business = await businessToolsResource.ensure();
        return await business.invoke(name, input, caller);
      } finally {
        inFlight--;
      }
    },
  });
  maintenanceChecks.set(db, () => inFlight === 0);
  const businessToolsModule: IElectronModule = {
    name: 'T3BusinessTools',
    register() {},
    async destroy() {
      profileBusinessTools.delete(db);
      await businessToolsResource.dispose();
    },
  };

  const pluginComposed = composePlugins({
    db,
    paths: {
      pluginCodeRoot: profilePaths.pluginCodeRoot,
      pluginDataRoot: profilePaths.pluginDataRoot,
    },
    registry: pluginRegistry,
    tools: pluginTools,
    localToolProviders: pluginLocalToolProviders.providers,
    // Explicit, local developer startup only. Never available to packaged builds or renderer IPC.
    developmentUpdate:
      !app.isPackaged &&
      process.env.MEMOFLOW_DEV_PLUGIN_ID &&
      process.env.MEMOFLOW_DEV_PLUGIN_ARCHIVE
        ? {
            pluginId: process.env.MEMOFLOW_DEV_PLUGIN_ID,
            archive: process.env.MEMOFLOW_DEV_PLUGIN_ARCHIVE,
            onError: (error) => logger.warn('Local development plugin update rejected', { error }),
          }
        : undefined,
    capabilitySources: {
      goals: goalComposed.applicationPort,
      knowledge: localVaultRuntime,
      ...(aiComposed.contextService ? { context: aiComposed.contextService } : {}),
      relation: relationService,
      notification: notificationComposed.requestedWriter,
    },
    pluginUi: {
      // The main window is partition-isolated, so bind the plugin scheme there.
      ports: createElectronPluginUiHost(getProfilePartition(profilePaths.profileId)),
      openExternal: (url) => shell.openExternal(url).then(() => undefined),
      // Explicit user-approved integration. Never expose owner ids, credentials,
      // filesystem locations or another Profile's identity to a plugin.
      profileIdentity: async (pluginId) => {
        if (pluginId !== 'bodysense.body') return undefined;
        const runtime = mainRuntime()?.profileRuntimeManager;
        if (!runtime || runtime.getActiveProfileId() !== profilePaths.profileId) return undefined;
        const descriptor = await runtime.getActiveProfileDescriptor();
        if (!descriptor || descriptor.profileId !== profilePaths.profileId) return undefined;
        const raw = await new ProfileAvatarStore(runtime.getSharedResolver()).read(
          descriptor.profileId,
        );
        let avatar: string | null = null;
        if (raw && raw.length <= 12 * 1024 * 1024) {
          const image = nativeImage.createFromDataURL(raw);
          if (!image.isEmpty()) {
            const thumb = image.resize({ width: 96, height: 96, quality: 'good' }).toDataURL();
            if (thumb.length <= 131072) avatar = thumb;
          }
        }
        if (runtime.getActiveProfileId() !== profilePaths.profileId) return undefined;
        return { displayName: descriptor.displayName.slice(0, 128), avatar };
      },
      // Host-owned identity for relation/notification. The live selection store
      // supplies the Goal ids the renderer currently has selected or open.
      selection: { identityId: profileIdentityId },
      selectionStore: pluginSelection,
    },
  });

  const dataPortabilityElectronModule = composeDataPortability({
    portableCapabilities: [
      accountComposed.portableCapability,
      settingElectronModule.portableCapability,
      notificationComposed.module.portableCapability,
      routineComposed.portableCapability,
      scheduleComposed.portableCapability,
      notificationComposed.portableFactCapability,
      createLabelPortableCapability(labelService),
      goalComposed.portableCapability,
      taskComposed.portableCapability,
    ],
  });

  const repositoryElectronModule = composeRepository({ localVaultPort: localVaultRuntime });
  const accessPermissionsElectronModule = createAccessPermissionsElectronModule({
    readT3Service: () =>
      mainRuntime()?.profileRuntimeManager.getT3ServiceSnapshot() ?? {
        state: 'stopped',
        httpBaseUrl: null,
      },
  });

  // The Profile owns local services; windows only present the active runtime.
  mainRuntime()?.profileRuntimeManager.setScheduleRuntimeController(
    scheduleComposed.runtimeController,
  );

  await bootstrapper
    // Core services
    .register(accountComposed.module)
    .register(syncStatusModule)
    .register(settingElectronModule)
    .register(notificationComposed.module)
    .register(routineConfigurationElectronModule)
    .register(dataPortabilityElectronModule)
    // Feature modules
    .register(goalComposed.module)
    .register(goalWorkspaceElectronModule)
    .register(taskWorkspaceElectronModule)
    .register(labelElectronModule)
    .register(goalKnowledgeElectronModule)
    .register(taskElectronModule)
    .register(scheduleComposed.calendarModule)
    .register(scheduleComposed.schedulerModule)
    .register(interventionWindowElectronModule)
    .register(focusWindowElectronModule)
    .register(aiComposed.module)
    .register(businessToolsModule)
    .register(accessPermissionsElectronModule)
    .register(pluginComposed.module)
    .register(repositoryElectronModule);

  const initTime = performance.now() - startTime;
  logger.info(`Business modules registered in ${initTime.toFixed(2)}ms`);
  startupDiagnostics.mark('business-services-registered', {
    durationMs: Math.round(initTime * 10) / 10,
  });
}

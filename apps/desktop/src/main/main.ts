import './runtime-init';
import { NotificationChannelType } from '@memoflow/notification-contracts';
import { DesktopProfileImportService } from './profile/desktop-profile-import-service';
import { registerProfileImportIpc } from './profile/profile-import-ipc';
/**
 * Electron Main Process Entry Point
 *
 * Two-phase startup for multi-profile architecture:
 *
 * Phase A — Shell Runtime (runs at app start):
 *   - Shared paths, ProfileRegistry, DesktopProfileRuntimeManager
 *   - Login window and shared auth IPC
 *
 * Phase B — Profile Runtime (runs after successful login):
 *   - Per-profile PowerSync database
 *   - Per-profile ElectronBootstrapper with all business modules
 *   - Main window and schedule runtime
 */

import path from 'node:path';
import { app, session, BrowserWindow, shell, nativeImage, dialog } from 'electron';
import { ProfileAvatarStore } from './profile/profile-avatar-store';
import { clearDesktopStorageCache } from './paths/clear-storage-cache';
import { runIdentityResetOnce } from './profile/identity-reset';
import { initMemoryMonitorForDev, registerCacheIpcHandlers } from './utils';
import { registerAppLifecycleHandlers } from './lifecycle';
import { DesktopShutdownCoordinator } from './lifecycle/desktop-shutdown-coordinator';
import { ElectronBootstrapper } from './bootstrap';

// ── Module Electron Entry Points ─────────────────────────────────────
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
import { createGoalKnowledgeElectronModule } from './modules/relation/relation.electron-module';
import { BindGoalKnowledgeNoteService } from './modules/relation/bind-goal-knowledge-note';
import { LocalVaultKnowledgeDocumentRefResolver } from './modules/relation/local-vault-knowledge-document-ref.resolver';
import { LocalVaultKnowledgeWorkspaceResolver } from './modules/relation/local-vault-knowledge-workspace.resolver';
import { createGoalWorkspaceElectronModule } from './modules/goal/goal-workspace.electron-module';
import { createTaskWorkspaceElectronModule } from './modules/task/task-workspace.electron-module';
import { createSystemClock } from '@memoflow/time';
import { createLabelElectronModule } from './modules/label/label.electron-module';
import { composeGoal } from './runtime/compose-goal';
import { composeTask } from './runtime/compose-task';
import { composeAccount } from './runtime/compose-account';
import { composeNotification } from './runtime/compose-notification';
import { composeRoutine } from './runtime/compose-routine';
import { registerRoutineNotificationOwnerCommands } from '@memoflow/routine';
import { createRoutineConfigurationElectronModule } from './modules/routine/configuration.electron-module';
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
} from './modules/routine';
import { composeSchedule } from './runtime/compose-schedule';
import { composeSetting } from './runtime/compose-setting';
import { composeDataPortability } from './runtime/compose-data-portability';
import { composeAI } from './runtime/compose-ai';
import { composePlugins } from './runtime/compose-plugins';
import {
  composeMemory,
  type ExternalMemoryConfig,
  type ExternalMemorySourceConfig,
} from './runtime/compose-memory';
import {
  DesktopMemoryServiceStore,
  memoryServiceSourceId,
} from './modules/ai/memory-service-store';
import { DesktopMemoryCredentialStore } from './modules/ai/memory-credential-store';
import { createMemoryServiceSettingsService } from './modules/ai/memory-service-settings';
import { createMemoryServiceBindingPort } from './modules/ai/memory-service-binding';
import { findMemoryServiceAdapter } from './modules/ai/memory-service-adapters';
import { getProfilePartition } from './profile/profile-partition';
import {
  createElectronPluginUiHost,
  registerPluginUiSchemePrivileges,
} from './plugins/plugin-ui-electron';
import { PluginRegistry } from './plugins/plugin-registry';
import { PluginSelectionStore } from './plugins/plugin-selection-store';
import { PluginLocalToolProviderRegistry } from './plugins/plugin-local-tool-provider';
import { PluginToolRegistry } from './plugins/plugin-tool-registry';
import { DesktopNativePanelBridge } from './modules/ai/desktop-native-panel-bridge';
import { composeRepository } from './runtime/compose-repository';
import { DesktopAnalyticsReadAdapter } from './modules/ai/desktop-analytics-read.adapter';
import { DesktopActivityAIReadAdapter } from './modules/ai/desktop-activity-read.adapter';
import { DesktopPlannerAIReadAdapter } from './modules/ai/planner-read.adapter';
import { DesktopNotificationAIReadAdapter } from './modules/ai/notification-read.adapter';
import { DesktopKnowledgeNotePersistenceAdapter } from './modules/ai/desktop-knowledge-note-persistence.adapter';
import { DesktopKnowledgeSourceAdapter } from './modules/ai/desktop-knowledge-source.adapter';
import { configureDesktopShellIdentity } from './utils/app-icon';
import { getApiBaseUrl } from './utils/api-config';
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
import { AIStreamChannels } from '@memoflow/desktop-contracts';
import { ok, ResultErrorException } from '@memoflow/transport-contracts/result';
import { toGoalReference, toKeyResultReference } from '@memoflow/goal-contracts';
import { getSharedPathResolver } from './runtime-init';
import { WindowManager } from './lifecycle/window-manager';
import type { ProfilePathResolver } from './paths';
import { ProfileRegistry } from './profile/profile-registry';
import { registerManagedProviderCli } from './ipc/provider-installation-gate';
import { DesktopProfileRuntimeManager } from './profile/desktop-profile-runtime-manager';
import { registerProfileAccessIpc } from './profile/profile-access-ipc';
import { ProfileAutoEnterPreference } from './profile/profile-auto-enter-preference';
import { registerProfileAvatarIpc } from './profile/profile-avatar-ipc';
import { registerCloudAuthIpc } from './profile/cloud-auth-ipc';
import { registerExternalAgentIpc } from './profile/external-agent-ipc';
import { CloudSessionStore } from './profile/cloud-session-store';
import { DesktopCloudConnectionManager } from './profile/desktop-cloud-connection-manager';
import { DesktopCloudConnectionService } from './profile/desktop-cloud-connection-service';
import { DesktopCloudSignInService } from './profile/desktop-cloud-sign-in-service';
import { GithubSignInCoordinator } from './profile/github-sign-in-coordinator';
import { DeviceAuthCoordinator } from './profile/device-auth-coordinator';
import type { PowerSyncDatabase } from '@powersync/node';
import { getCurrentSyncHealth, refreshSyncHealth, subscribeSyncHealth } from './database/powersync';
import { createDesktopSyncStatusModule } from './sync/desktop-sync-status';
import { DesktopMainRuntime } from './desktop-main-runtime';
import { composeDesktopUpdateShellRuntime } from './modules/desktop-update/runtime/desktop-update-shell';
import { resolveDesktopUpdateE2EConfig } from './modules/desktop-update/runtime/desktop-update-e2e-harness';
import { DesktopUpdateDiagnosticsService } from './modules/desktop-update/application/desktop-update-diagnostics';
import { registerDesktopUpdateIpc } from './modules/desktop-update/runtime/desktop-update-ipc';
import { UpdateInstallCoordinator } from './modules/desktop-update/application/update-install-coordinator';
import { FileDesktopUpdateInstallReceiptStore } from './modules/desktop-update/infrastructure/update-install-receipt.store';
import { verifyPendingDesktopUpdateInstall } from './modules/desktop-update/application/verify-pending-update-install';

configureDesktopShellIdentity();

const logger = createLogger('DesktopMain');
let mainRuntime: DesktopMainRuntime | null = null;
const desktopShutdownCoordinator = new DesktopShutdownCoordinator({
  cleanup: async (reason) => {
    const runtime = mainRuntime;
    if (!runtime) return;

    await runtime.dispose({
      // UpdateInstallCoordinator must retain the updater engine until it calls
      // quitAndInstall() after all other destructive cleanup has settled.
      preserveDesktopUpdateForHandoff: reason === 'update-install',
    });
  },
});
const windowManager = new WindowManager();
const maintenanceChecks = new WeakMap<PowerSyncDatabase, () => boolean>();
let activeFocusWindowController: FocusWindowController | null = null;
let activeInterventionWindowController: InterventionWindowController | null = null;
type StartStopRuntime = { start: () => void; stop: () => void };
let activeReminderActivityRuntime: StartStopRuntime | null = null;
let activeReminderElapsedRuntime: StartStopRuntime | null = null;
let activeReminderUsageRuntime: StartStopRuntime | null = null;
let activeReminderDurableLocalRuntime:
  | ReturnType<typeof composeRoutine>['durableLocalRuntime']
  | null = null;
let activeReminderOccurrenceFlush: (() => Promise<void>) | null = null;
/**
 * Per-Profile entry point for an immediate profile-sync flush after the cloud
 * session/connection is restored. Populated when the Profile's account module is
 * registered and cleared on deactivation.
 */
const profileSyncFlushers = new Map<string, () => Promise<boolean>>();

/**
 * Register all business modules on a bootstrapper for the active profile.
 * Called by DesktopProfileRuntimeManager during profile activation.
 */
async function registerBusinessModules(
  bootstrapper: ElectronBootstrapper,
  db: PowerSyncDatabase,
  profilePaths: ProfilePathResolver,
  getCloudAccessToken: () => Promise<string | null>,
  closeCurrentCloudConnection: () => Promise<void>,
  restoreCloudConnection: () => Promise<void>,
): Promise<void> {
  const startTime = performance.now();

  // R0-1：runtime ownership —— 明确"哪个宿主在运行、当前进程是谁"。
  // Desktop 是本地 scheduler 宿主（schedule.runtime 的内存队列），
  // 与 cloud API 分开记录，供双宿主对账。
  const ownership = createRuntimeOwnership('desktop-local', undefined, () => new Date());
  logger.info('[runtime-ownership] Desktop host ownership', ownership);

  const profileIdentityId = mainRuntime?.profileRuntimeManager.getCurrentIdentityId();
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
      const editor = mainRuntime?.externalEditor;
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
    beforeReleaseBinding: (bindingId): Promise<void> =>
      aiComposed.releaseVaultIndex(profileIdentityId, bindingId),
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
      const renderer = mainRuntime?.notification;
      if (!renderer) return false;
      const payload = dto as Record<string, unknown>;
      const delivery = context as { identityId?: string; deliveryId?: string } | undefined;
      if (
        !delivery?.identityId ||
        delivery.identityId !== mainRuntime?.profileRuntimeManager.getCurrentIdentityId()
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
  activeReminderActivityRuntime = routineComposed.activityRuntime;
  activeReminderElapsedRuntime = routineComposed.elapsedRuntime;
  activeReminderUsageRuntime = routineComposed.activeUsageRuntime;
  activeReminderDurableLocalRuntime = routineComposed.durableLocalRuntime;
  activeReminderOccurrenceFlush = routineComposed.flushRoutineOccurrencePersistence;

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
  activeInterventionWindowController = interventionWindowController;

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
  activeFocusWindowController = focusWindowController;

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
      const profile = await mainRuntime?.profileRuntimeManager.getActiveProfileDescriptor();
      // Unknown ownership fails closed until profile activation finishes.
      return profile?.profileKind !== 'local';
    },
    shouldExecuteIdentity: (candidateIdentityId) => {
      const identityId = mainRuntime?.profileRuntimeManager.getCurrentIdentityId() ?? null;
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
      getProfileId: () => mainRuntime?.profileRuntimeManager.getActiveProfileId() ?? null,
      getCloudAccountId: () =>
        mainRuntime?.profileRuntimeManager.getActiveProfileDescriptorSync()?.cloudBinding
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
        const active = mainRuntime?.profileRuntimeManager.getActiveProfileDescriptorSync();
        return active?.profileId === profilePaths.profileId
          ? (active.cloudBinding?.cloudAccountId ?? null)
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
          mainRuntime?.profileRuntimeManager.getActiveProfileDescriptorSync() ?? null;
        if (!descriptor?.cloudBinding || descriptor.profileId !== profilePaths.profileId) return;
        await mainRuntime?.profileRuntimeManager.updateProfileDisplayName(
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
          mainRuntime?.profileRuntimeManager.getActiveProfileDescriptorSync()?.cloudBinding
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
    profileSyncFlushers.set(profilePaths.profileId, accountComposed.flushProfileSync);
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
  // Plugin runtime metadata and the mutable tool registry exist before composeAI:
  // AI composes first, then plugin activation fills the same registry.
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
  // Profile-scoped memory (M11): one composition feeds the AI IPC surface,
  // the BYOA turn port and plugin contribution discovery. A composition
  // failure degrades to legacy chat with memory unavailable; it never
  // blocks Profile activation or starts an external connection.
  const externalMemory = ((): ExternalMemoryConfig | undefined => {
    const endpoint = process.env.MEMOFLOW_MEMORY_MCP_ENDPOINT?.trim();
    const bank = process.env.MEMOFLOW_MEMORY_MCP_BANK?.trim();
    if (!endpoint || !bank) return undefined;
    try {
      const url = new URL(endpoint);
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
        throw new Error('invalid endpoint');
      }
    } catch {
      logger.warn('[memory] Ignoring invalid MEMOFLOW_MEMORY_MCP_ENDPOINT configuration');
      return undefined;
    }
    const credentialEnv = process.env.MEMOFLOW_MEMORY_MCP_CREDENTIAL_ENV?.trim();
    return {
      endpoint,
      bank,
      // Credential by reference only: the value is read at request time
      // from the named environment variable and never persisted.
      ...(credentialEnv
        ? {
            resolveCredential: async () => process.env[credentialEnv]?.trim() || undefined,
          }
        : {}),
    };
  })();
  // Settings-driven external memory services (M19, #1673). Stored per
  // Profile + identity; the legacy MEMOFLOW_MEMORY_MCP_* env config above is
  // still honored, with the precedence/dedup rule applied inside composeMemory.
  const memoryServiceStore = new DesktopMemoryServiceStore(profilePaths.storageDir);
  const memoryCredentialStore = new DesktopMemoryCredentialStore(profilePaths.storageDir);
  const memoryOwner = { profileId: profilePaths.profileId, identityId: profileIdentityId };
  let lastExternalServices: ExternalMemorySourceConfig[] = [];
  try {
    const configs = await memoryServiceStore.list(memoryOwner);
    lastExternalServices = configs.flatMap((config) => {
      const adapter = findMemoryServiceAdapter(config.serviceId);
      if (!adapter) return [];
      return [
        {
          configId: config.configId,
          serviceId: config.serviceId,
          sourceId: memoryServiceSourceId(config.serviceId, config.configId),
          revision: config.revision,
          endpoint: config.endpoint,
          bank: config.bank,
          displayName: config.displayName,
          serviceName: adapter.description.displayName,
          toolMap: config.toolMap as ExternalMemorySourceConfig['toolMap'],
          resolveCredential: () => memoryCredentialStore.resolve(memoryOwner, config.configId),
          // The shipped registry owns the service: the composition asks it
          // for a provider instead of knowing which service it is.
          createProvider: adapter.createProvider,
        } satisfies ExternalMemorySourceConfig,
      ];
    });
  } catch (error) {
    logger.warn('[memory] Ignoring unreadable external memory service settings', { error });
  }
  const memoryComposed = await composeMemory({
    profileId: profilePaths.profileId,
    identityId: profileIdentityId,
    storageDir: profilePaths.storageDir,
    dialogs: {
      showOpenDialog: (options) => dialog.showOpenDialog(options),
    },
    registry: pluginRegistry,
    tools: pluginTools,
    isActive: () =>
      mainRuntime?.profileRuntimeManager.getActiveProfileId() === profilePaths.profileId,
    external: externalMemory,
    externalServices: lastExternalServices,
  }).catch((error: unknown) => {
    logger.warn('[memory] Memory composition unavailable for this Profile', { error });
    return undefined;
  });
  const refreshExternalMemoryServices = async (): Promise<void> => {
    if (!memoryComposed) return;
    try {
      const configs = await memoryServiceStore.list(memoryOwner);
      lastExternalServices = configs.flatMap((config) => {
        const adapter = findMemoryServiceAdapter(config.serviceId);
        if (!adapter) return [];
        return [
          {
            configId: config.configId,
            serviceId: config.serviceId,
            sourceId: memoryServiceSourceId(config.serviceId, config.configId),
            revision: config.revision,
            endpoint: config.endpoint,
            bank: config.bank,
            displayName: config.displayName,
            serviceName: adapter.description.displayName,
            toolMap: config.toolMap as ExternalMemorySourceConfig['toolMap'],
            resolveCredential: () => memoryCredentialStore.resolve(memoryOwner, config.configId),
            createProvider: adapter.createProvider,
          } satisfies ExternalMemorySourceConfig,
        ];
      });
      await memoryComposed.refreshExternalServices(lastExternalServices);
    } catch (error) {
      logger.warn('[memory] Failed to refresh external memory services', { error });
    }
  };
  const memoryServiceSettingsBase = memoryComposed
    ? createMemoryServiceSettingsService({
        store: memoryServiceStore,
        credentials: memoryCredentialStore,
        memory: createMemoryServiceBindingPort({
          memory: memoryComposed.service,
          listConfigs: () => memoryServiceStore.list(memoryOwner),
          profileId: profilePaths.profileId,
          identityId: profileIdentityId,
          isActive: () =>
            mainRuntime?.profileRuntimeManager.getActiveProfileId() === profilePaths.profileId,
        }),
      })
    : undefined;
  // Every settings mutation re-evaluates the external sources so a changed,
  // disabled or removed destination invalidates its old selection, draft and
  // connection immediately (M19 invalidation rules).
  const memoryServiceSettings = memoryServiceSettingsBase
    ? {
        ...memoryServiceSettingsBase,
        save: async (...args: Parameters<typeof memoryServiceSettingsBase.save>) => {
          const result = await memoryServiceSettingsBase.save(...args);
          if (result.status === 'ok') await refreshExternalMemoryServices();
          return result;
        },
        remove: async (...args: Parameters<typeof memoryServiceSettingsBase.remove>) => {
          const result = await memoryServiceSettingsBase.remove(...args);
          if (result.status === 'ok') await refreshExternalMemoryServices();
          return result;
        },
      }
    : undefined;
  const aiComposed = composeAI({
    db,
    pluginTools,
    contextRoot: path.join(profilePaths.storageDir, 'context'),
    readableDatasets: () => pluginRegistry.readableDatasets(),
    localAgent: {
      cwd: path.join(profilePaths.storageDir, 'local-agents'),
      discoveryPath: path.join(profilePaths.storageDir, 'local-mcp', 'endpoint.json'),
      isActive: () =>
        mainRuntime?.profileRuntimeManager.getActiveProfileId() === profilePaths.profileId,
      // Directory snapshots are content-only; every live window gets the same
      // idempotent payload and applies it to its own in-memory view.
      onSnapshotChange: (change) => {
        for (const window of BrowserWindow.getAllWindows()) {
          if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
          window.webContents.send(AIStreamChannels.LOCAL_AGENT_CATALOG, change);
        }
      },
    },
    panelBridge: new DesktopNativePanelBridge({
      getMainWindow: () => windowManager.getMainWindow(),
      isActive: () =>
        mainRuntime?.profileRuntimeManager.getActiveProfileId() === profilePaths.profileId,
    }),
    knowledgeNotePersistence: knowledgeNoteAdapter,
    knowledgeNoteWrite: knowledgeNoteAdapter,
    knowledgeSourcePort: new DesktopKnowledgeSourceAdapter(localVaultRuntime),
    analyticsReadPort: analyticsReadAdapter,
    goalApplicationPort: goalComposed.applicationPort,
    taskApplicationPort: taskComposed.applicationPort,
    goalKnowledgeService,
    bindKnowledgeNote: bindGoalKnowledgeNoteService,
    knowledgeDocumentRefResolver: localVaultKnowledgeRefResolver,
    relationService,
    routineCommandPort: routineComposed.routineCommandPort,
    scheduleEventApi: scheduleComposed.eventApi,
    notificationInbox: notificationComposed.inbox,
    userTimeContextPort: settingElectronModule.userTimeContextPort,
    labelService,
    memory: memoryComposed,
    ...(memoryServiceSettings
      ? {
          memoryServices: {
            port: memoryServiceSettings,
            profileId: () =>
              mainRuntime?.profileRuntimeManager.getActiveProfileId() === profilePaths.profileId
                ? profilePaths.profileId
                : null,
          },
        }
      : {}),
  });
  maintenanceChecks.set(db, aiComposed.idleForMaintenance);

  // Plugins compose after AI: the registry already belongs to the single MCP
  // server and the context service is shared, so activation only fills tools.
  const pluginComposed = composePlugins({
    db,
    paths: {
      pluginCodeRoot: profilePaths.pluginCodeRoot,
      pluginDataRoot: profilePaths.pluginDataRoot,
    },
    registry: pluginRegistry,
    tools: pluginTools,
    memory: memoryComposed,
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
        const runtime = mainRuntime?.profileRuntimeManager;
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
      aiComposed.portableCapability,
    ],
  });

  const repositoryElectronModule = composeRepository({ localVaultPort: localVaultRuntime });

  // The Profile owns local services; windows only present the active runtime.
  mainRuntime?.profileRuntimeManager.setScheduleRuntimeController(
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
    .register(pluginComposed.module)
    .register(repositoryElectronModule);

  const initTime = performance.now() - startTime;
  logger.info(`Business modules registered in ${initTime.toFixed(2)}ms`);
}

// ═══════════════════════════════════════════════════════════════════════
// Shell Runtime Initialization
// ═══════════════════════════════════════════════════════════════════════

/**
 * Initialize the shell runtime — shared infrastructure that runs before
 * any profile is selected. This is what runs at app startup.
 */
async function initializeShellRuntime(): Promise<void> {
  if (mainRuntime) {
    logger.warn('Shell runtime is already initialized; reusing process-owned runtime');
    return;
  }

  const startTime = performance.now();
  console.log('[Shell] Initializing shell runtime...');

  const sharedResolver = getSharedPathResolver();
  console.log(`[Shell] Root path: ${sharedResolver.roots.dataRoot}`);

  // #785 account-model change: the previous identity tree (guest Profiles, PIN
  // envelopes, cloud sessions, per-Profile data) is disposable by decision and
  // must be gone before the registry or any Profile runtime is composed.
  const identityReset = await runIdentityResetOnce(sharedResolver.roots);
  if (identityReset.executed) {
    logger.info('One-shot identity reset applied', {
      removedCount: identityReset.removedPaths.length,
    });
  }

  // Verify a pending update receipt before any Profile is opened. Update
  // verification is device-local shell state and must never depend on a
  // Profile DB or cloud session.
  const desktopUpdateReceiptStore = new FileDesktopUpdateInstallReceiptStore(
    sharedResolver.roots.stateRoot,
  );
  await verifyPendingDesktopUpdateInstall(app.getVersion(), desktopUpdateReceiptStore);

  // Initialize ProfileRegistry
  const profileRegistry = new ProfileRegistry(sharedResolver);
  await profileRegistry.load();
  console.log('[Shell] ProfileRegistry initialized');

  const autoEnterPreference = new ProfileAutoEnterPreference(
    path.join(sharedResolver.configDir, 'profile-auto-enter.json'),
  );
  const profileRuntimeManager = new DesktopProfileRuntimeManager(
    sharedResolver,
    profileRegistry,
    createSystemClock(),
    autoEnterPreference,
  );
  registerManagedProviderCli(
    sharedResolver.roots.stateRoot,
    () => windowManager.getMainWindow(),
    () => profileRuntimeManager.getActiveProfileId(),
    (id, work) => profileRegistry.withSingleProfile(id, work),
    (db) => maintenanceChecks.get(db)?.() === true,
  );
  const cloudSessionStore = new CloudSessionStore(sharedResolver.roots.dataRoot);
  const cloudConnectionManager = new DesktopCloudConnectionManager(
    cloudSessionStore,
    profileRuntimeManager,
    fetch,
    {
      onSessionRestored(profileId) {
        if (profileRuntimeManager.getActiveProfileId() !== profileId) return;
        const flush = profileSyncFlushers.get(profileId);
        if (!flush) return;
        void flush().catch((error) => {
          logger.warn('Account profile flush after cloud session restore failed', { error });
        });
      },
    },
  );
  const cloudConnectionService = new DesktopCloudConnectionService(
    profileRuntimeManager,
    cloudSessionStore,
    cloudConnectionManager,
  );
  // Sign-in from the identity window runs before any Profile is active; it
  // registers or finds the cloud Profile and opens it itself.
  const cloudSignInService = new DesktopCloudSignInService(
    profileRuntimeManager,
    cloudSessionStore,
  );
  const deviceAuthCoordinator = new DeviceAuthCoordinator(
    profileRuntimeManager,
    cloudConnectionService,
  );

  const githubSignInCoordinator = new GithubSignInCoordinator(cloudSignInService);

  // Desktop Update is a process/Shell capability. Compose it before any
  // Profile is activated and never pass Profile/Window dependencies into it.
  const electronProcess = process as typeof process & {
    readonly mas?: boolean;
    readonly windowsStore?: boolean;
  };
  const desktopUpdateE2EConfig = resolveDesktopUpdateE2EConfig({
    isPackaged: app.isPackaged,
    env: process.env,
  });
  const desktopUpdateShell = composeDesktopUpdateShellRuntime(
    {
      currentVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      platform: process.platform,
      resourcesPath: process.resourcesPath,
      execPath: process.execPath,
      isMacAppStore: electronProcess.mas === true,
      isWindowsStore: electronProcess.windowsStore === true,
      env: process.env,
    },
    desktopUpdateE2EConfig
      ? {
          feedOverride: desktopUpdateE2EConfig.feed,
          policy: { mode: 'manual' },
        }
      : {},
  );

  const desktopUpdateInstallCoordinator = new UpdateInstallCoordinator({
    update: desktopUpdateShell.coordinator,
    shutdown: desktopShutdownCoordinator,
    receiptStore: desktopUpdateReceiptStore,
    // app.exit bypasses before-quit by design. It is used only after the shared
    // destructive cleanup path has settled and updater handoff failed/stalled.
    forceExit: () => app.exit(0),
  });

  const desktopUpdateDiagnostics = new DesktopUpdateDiagnosticsService(
    desktopUpdateShell.coordinator,
    desktopUpdateReceiptStore,
  );

  // Assemble the explicit process runtime owner. Profile lock/switch and
  // BrowserWindow recreation do not recreate or dispose Desktop Update.
  mainRuntime = new DesktopMainRuntime(
    windowManager,
    profileRuntimeManager,
    desktopUpdateShell.coordinator,
    desktopUpdateInstallCoordinator,
    desktopUpdateReceiptStore,
    desktopUpdateDiagnostics,
  );
  mainRuntime.setDeviceAuthCoordinator(deviceAuthCoordinator);
  mainRuntime.setGithubSignInCoordinator(githubSignInCoordinator);

  const desktopUpdateSnapshot = await desktopUpdateShell.coordinator.initialize();
  const desktopUpdateIpc = registerDesktopUpdateIpc({
    update: desktopUpdateShell.coordinator,
    install: desktopUpdateInstallCoordinator,
    diagnostics: desktopUpdateDiagnostics,
  });
  mainRuntime.setDesktopUpdateIpcDisposer(() => desktopUpdateIpc.destroy());
  logger.info('Desktop Update shell runtime initialized', {
    owner: desktopUpdateShell.installation.owner,
    ownershipReason: desktopUpdateShell.installation.reason,
    state: desktopUpdateSnapshot.state.type,
  });
  registerProfileImportIpc(
    new DesktopProfileImportService(profileRuntimeManager, cloudSessionStore, {
      enableLocalImport: true,
    }),
  );
  registerProfileAccessIpc(
    profileRegistry,
    profileRuntimeManager,
    cloudConnectionManager,
    windowManager,
    deviceAuthCoordinator,
    autoEnterPreference,
  );
  registerProfileAvatarIpc(profileRuntimeManager);
  registerCloudAuthIpc(
    profileRegistry,
    profileRuntimeManager,
    cloudSessionStore,
    cloudConnectionManager,
    deviceAuthCoordinator,
    cloudSignInService,
    githubSignInCoordinator,
    windowManager,
  );
  registerExternalAgentIpc({
    runtime: profileRuntimeManager,
    sessions: cloudSessionStore,
  });

  // Set up module registration — this closure captures the business module
  // creation logic and provides it to the runtime manager for profile activation
  profileRuntimeManager.setModuleRegistration(async (bootstrapper, db, profilePaths) => {
    await registerBusinessModules(
      bootstrapper,
      db,
      profilePaths,
      async () => {
        if (profileRuntimeManager.getActiveProfileId() !== profilePaths.profileId) return null;
        const token = await cloudSessionStore.getValidToken(profilePaths.profileId);
        return profileRuntimeManager.getActiveProfileId() === profilePaths.profileId ? token : null;
      },
      async () => {
        await profileRuntimeManager.runExclusive(async () => {
          if (profileRuntimeManager.getActiveProfileId() !== profilePaths.profileId) return;
          await cloudConnectionManager.clearSession(profilePaths.profileId);
        });
      },
      async () => {
        const descriptor = profileRuntimeManager.getActiveProfileDescriptorSync();
        if (descriptor?.profileId !== profilePaths.profileId) return;
        await cloudConnectionManager.restore(descriptor);
      },
    );
  });
  profileRuntimeManager.setAfterActivation(async (profile) => {
    void cloudConnectionManager.restore(profile).catch((error) => {
      logger.warn('Cloud connection restore failed; Profile remains locally available', { error });
    });
    try {
      activeInterventionWindowController?.restoreIdentity(profile.localOwnerId);
    } catch (error) {
      logger.warn('InterventionWindow restore failed; InterventionRuntime remains authoritative', {
        error,
      });
    }
    await activeFocusWindowController?.restoreIdentity(profile.localOwnerId).catch((error) => {
      logger.warn('FocusWindow restore failed; ProtocolSession remains durable', { error });
    });
  });
  profileRuntimeManager.setBeforeDeactivation((profileId) => {
    const usageRuntime = activeReminderUsageRuntime;
    const elapsedRuntime = activeReminderElapsedRuntime;
    const activityRuntime = activeReminderActivityRuntime;
    const durableLocalRuntime = activeReminderDurableLocalRuntime;
    return {
      async drain() {
        usageRuntime?.stop();
        elapsedRuntime?.stop();
        activityRuntime?.stop();
        await durableLocalRuntime?.stop();
        await activeReminderOccurrenceFlush?.();
      },
      async resume() {
        // A failed flush or a sign-out veto leaves every shell binding intact.
        activityRuntime?.start();
        elapsedRuntime?.start();
        usageRuntime?.start();
        await durableLocalRuntime?.start();
      },
      async commit() {
        await cloudConnectionManager.cancel();
        profileSyncFlushers.delete(profileId);
        activeReminderUsageRuntime = null;
        activeReminderElapsedRuntime = null;
        activeReminderActivityRuntime = null;
        activeReminderDurableLocalRuntime = null;
        activeReminderOccurrenceFlush = null;
        mainRuntime?.notification?.clearPresentation();
        activeInterventionWindowController = null;
        activeFocusWindowController = null;
      },
    };
  });

  // Cross-module event listeners (task→goal 联动) 现由 composeGoal 把
  // createGoalEventListenersRuntime 作为模块自有运行时贡献注入 GoalModuleInstance
  // （见 packages/goal/src/server/infrastructure/runtime/goal-event-listeners.runtime.ts），
  // 在 profile 激活、module start() 时随模块一起启动；不再由 shell 层集中初始化。

  // Ancillary
  initMemoryMonitorForDev();
  registerCacheIpcHandlers(() =>
    clearDesktopStorageCache(sharedResolver.roots, [
      session.defaultSession,
      ...BrowserWindow.getAllWindows().map((window) => window.webContents.session),
    ]),
  );

  const initTime = performance.now() - startTime;
  console.log(`[Shell] Shell runtime initialized in ${initTime.toFixed(2)}ms`);
}

// ═══════════════════════════════════════════════════════════════════════
// Lifecycle
// ═══════════════════════════════════════════════════════════════════════

// Must run before `app.ready`; the handler itself is bound per Profile partition.
registerPluginUiSchemePrivileges();

registerAppLifecycleHandlers(
  initializeShellRuntime,
  () => mainRuntime,
  windowManager,
  desktopShutdownCoordinator,
);

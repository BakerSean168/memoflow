/**
 * Shell runtime initialization.
 * Shell 运行时初始化。
 *
 * Extracted from `main.ts` as part of #1677 Phase 3 (desktop main split). This
 * module owns the shared, pre-Profile infrastructure that runs at app startup:
 * profile registry, profile runtime manager, cloud connection services,
 * desktop-update shell capabilities, shell-level IPC registrations, the
 * per-Profile module-registration hooks and the ancillary dev/cache handlers.
 *
 * 本模块由 #1677 Phase 3（desktop main 拆解）从 `main.ts` 抽出，负责启动时、任何
 * Profile 被选中之前的共享基础设施：Profile 注册表、Profile 运行时管理器、云连接
 * 服务、桌面更新 shell 能力、shell 级 IPC 注册、按 Profile 的模块注册钩子，以及
 * 开发/缓存辅助处理器。
 *
 * Behavior is identical to the original inline `initializeShellRuntime`: the
 * startup order, IPC registration set and close/restore semantics are unchanged.
 *
 * @module lifecycle/shell-runtime
 */

import path from 'node:path';
import { app, session, BrowserWindow } from 'electron';
import { registerProfileImportIpc } from '../profile/profile-import-ipc';
import { DesktopProfileImportService } from '../profile/desktop-profile-import-service';
import { clearDesktopStorageCache } from '../paths/clear-storage-cache';
import { runIdentityResetOnce } from '../profile/identity-reset';
import { initMemoryMonitorForDev, registerCacheIpcHandlers } from '../utils';
import { registerManagedProviderCli } from '../ipc/provider-installation-gate';
import { DesktopProfileRuntimeManager } from '../profile/desktop-profile-runtime-manager';
import { registerProfileAccessIpc } from '../profile/profile-access-ipc';
import { ProfileAutoEnterPreference } from '../profile/profile-auto-enter-preference';
import { MobilePairingPreference } from '../profile/mobile-pairing-preference';
import { registerProfileAvatarIpc } from '../profile/profile-avatar-ipc';
import { registerCloudAuthIpc } from '../profile/cloud-auth-ipc';
import { registerT3ProfileIpc } from '../ipc/t3-profile-ipc';
import { registerWebPanelIpc } from '../ipc/web-panel-ipc';
import { registerMobilePairingIpc } from '../ipc/mobile-pairing-ipc';
import { registerExternalAgentIpc } from '../profile/external-agent-ipc';
import { CloudSessionStore } from '../profile/cloud-session-store';
import { DesktopCloudConnectionManager } from '../profile/desktop-cloud-connection-manager';
import { DesktopCloudConnectionService } from '../profile/desktop-cloud-connection-service';
import { DesktopCloudSignInService } from '../profile/desktop-cloud-sign-in-service';
import { GithubSignInCoordinator } from '../profile/github-sign-in-coordinator';
import { DeviceAuthCoordinator } from '../profile/device-auth-coordinator';
import { ProfileRegistry } from '../profile/profile-registry';
import { DesktopMainRuntime } from '../desktop-main-runtime';
import { composeDesktopUpdateShellRuntime } from '../modules/desktop-update/runtime/desktop-update-shell';
import { resolveDesktopUpdateE2EConfig } from '../modules/desktop-update/runtime/desktop-update-e2e-harness';
import { DesktopUpdateDiagnosticsService } from '../modules/desktop-update/application/desktop-update-diagnostics';
import { registerDesktopUpdateIpc } from '../modules/desktop-update/runtime/desktop-update-ipc';
import { UpdateInstallCoordinator } from '../modules/desktop-update/application/update-install-coordinator';
import { FileDesktopUpdateInstallReceiptStore } from '../modules/desktop-update/infrastructure/update-install-receipt.store';
import { verifyPendingDesktopUpdateInstall } from '../modules/desktop-update/application/verify-pending-update-install';
import { createSystemClock } from '@memoflow/time';
import { getSharedPathResolver } from '../runtime-init';
import type { WindowManager } from './window-manager';
import type { DesktopShutdownCoordinator } from './desktop-shutdown-coordinator';
import type { DesktopPerformanceSettings } from './desktop-performance-settings';
import { createLogger } from '@memoflow/utils/logger';
import type { PowerSyncDatabase } from '@powersync/node';
import type {
  ActiveProfileRuntimeSlot,
  ProfileBusinessCompositionDependencies,
} from '../runtime/profile-composition';

const logger = createLogger('DesktopMain');

/** Shell-owned runtime state shared with the Profile composition closure. */
export interface ShellRuntimeState {
  /** Accessibility bridge for the module-level `mainRuntime` getter. */
  readonly getMainRuntime: () => DesktopMainRuntime | null;
  readonly windowManager: WindowManager;
  readonly desktopShutdownCoordinator: DesktopShutdownCoordinator;
  readonly maintenanceChecks: WeakMap<PowerSyncDatabase, () => boolean>;
  readonly active: ActiveProfileRuntimeSlot;
}

/**
 * Creates shell state backed by the process-level runtime slot. The setter
 * writes the slot owned by main.ts, so main.ts keeps the single `mainRuntime`
 * binding while this module never assigns it directly.
 */
export function createShellRuntimeState(
  deps: Omit<ShellRuntimeState, 'getMainRuntime'> & {
    readonly getMainRuntime: () => DesktopMainRuntime | null;
    readonly setMainRuntime: (runtime: DesktopMainRuntime | null) => void;
  },
): ShellRuntimeState & { readonly setMainRuntime: (runtime: DesktopMainRuntime | null) => void } {
  return {
    getMainRuntime: deps.getMainRuntime,
    setMainRuntime: deps.setMainRuntime,
    windowManager: deps.windowManager,
    desktopShutdownCoordinator: deps.desktopShutdownCoordinator,
    maintenanceChecks: deps.maintenanceChecks,
    active: deps.active,
  };
}

/** Dependencies for the shell runtime initializer. */
export interface InitializeShellRuntimeDependencies extends ShellRuntimeState {
  /** Writes the process-level runtime slot owned by main.ts. */
  readonly setMainRuntime: (runtime: DesktopMainRuntime | null) => void;
  readonly performanceSettings?: DesktopPerformanceSettings;
  /** The Profile-level business module registration (lives in main.ts). */
  readonly registerBusinessModules: (deps: ProfileBusinessCompositionDependencies) => Promise<void>;
}

/**
 * Initialize the shell runtime — shared infrastructure that runs before
 * any profile is selected. This is what runs at app startup.
 */
export async function initializeShellRuntime(
  deps: InitializeShellRuntimeDependencies,
): Promise<void> {
  const {
    windowManager,
    desktopShutdownCoordinator,
    maintenanceChecks,
    active,
    registerBusinessModules,
  } = deps;

  if (deps.getMainRuntime()) {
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
  const mobilePairingPreference = new MobilePairingPreference(sharedResolver.roots.dataRoot);
  const profileRuntimeManager = new DesktopProfileRuntimeManager(
    sharedResolver,
    profileRegistry,
    createSystemClock(),
    autoEnterPreference,
    mobilePairingPreference,
  );
  if (deps.performanceSettings)
    profileRuntimeManager.configurePerformance(deps.performanceSettings);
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
        const flush = active.profileSyncFlushers.get(profileId);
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
  const mainRuntime = new DesktopMainRuntime(
    windowManager,
    profileRuntimeManager,
    desktopUpdateShell.coordinator,
    desktopUpdateInstallCoordinator,
    desktopUpdateReceiptStore,
    desktopUpdateDiagnostics,
  );
  deps.setMainRuntime(mainRuntime);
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
  const t3ProfileIpc = registerT3ProfileIpc(
    profileRuntimeManager,
    () => (windowManager.canNavigateToMainWindow() ? windowManager.getMainWindow() : null),
    { performance: deps.performanceSettings },
  );
  profileRuntimeManager.setT3ViewPresence(() => t3ProfileIpc.hasActiveViews());
  const webPanelIpc = registerWebPanelIpc(profileRuntimeManager, () =>
    windowManager.canNavigateToMainWindow() ? windowManager.getMainWindow() : null,
  );
  windowManager.setSleepGuard(() => t3ProfileIpc.canHibernate());
  registerMobilePairingIpc(profileRuntimeManager, () =>
    windowManager.canNavigateToMainWindow() ? windowManager.getMainWindow() : null,
  );
  registerExternalAgentIpc({
    runtime: profileRuntimeManager,
    sessions: cloudSessionStore,
  });

  // Set up module registration — this closure captures the business module
  // creation logic and provides it to the runtime manager for profile activation
  profileRuntimeManager.setModuleRegistration(async (bootstrapper, db, profilePaths) => {
    await registerBusinessModules({
      bootstrapper,
      db,
      profilePaths,
      getCloudAccessToken: async () => {
        if (profileRuntimeManager.getActiveProfileId() !== profilePaths.profileId) return null;
        const token = await cloudSessionStore.getValidToken(profilePaths.profileId);
        return profileRuntimeManager.getActiveProfileId() === profilePaths.profileId ? token : null;
      },
      closeCurrentCloudConnection: async () => {
        await profileRuntimeManager.runExclusive(async () => {
          if (profileRuntimeManager.getActiveProfileId() !== profilePaths.profileId) return;
          await cloudConnectionManager.clearSession(profilePaths.profileId);
        });
      },
      restoreCloudConnection: async () => {
        const descriptor = profileRuntimeManager.getActiveProfileDescriptorSync();
        if (descriptor?.profileId !== profilePaths.profileId) return;
        await cloudConnectionManager.restore(descriptor);
      },
      profile: profileRuntimeManager,
      getExternalEditor: () => deps.getMainRuntime()?.externalEditor,
      getNotificationRenderer: () => deps.getMainRuntime()?.notification,
      maintenanceChecks,
      active,
    });
  });
  profileRuntimeManager.setAfterActivation(async (profile) => {
    void cloudConnectionManager.restore(profile).catch((error) => {
      logger.warn('Cloud connection restore failed; Profile remains locally available', { error });
    });
    try {
      active.interventionWindowController?.restoreIdentity(profile.localOwnerId);
    } catch (error) {
      logger.warn('InterventionWindow restore failed; InterventionRuntime remains authoritative', {
        error,
      });
    }
    await active.focusWindowController?.restoreIdentity(profile.localOwnerId).catch((error) => {
      logger.warn('FocusWindow restore failed; ProtocolSession remains durable', { error });
    });
  });
  profileRuntimeManager.setBeforeDeactivation((profileId) => {
    const usageRuntime = active.reminderUsageRuntime;
    const elapsedRuntime = active.reminderElapsedRuntime;
    const activityRuntime = active.reminderActivityRuntime;
    const durableLocalRuntime = active.reminderDurableLocalRuntime;
    return {
      async drain() {
        usageRuntime?.stop();
        elapsedRuntime?.stop();
        activityRuntime?.stop();
        await durableLocalRuntime?.stop();
        await active.reminderOccurrenceFlush?.();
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
        active.profileSyncFlushers.delete(profileId);
        active.reminderUsageRuntime = null;
        active.reminderElapsedRuntime = null;
        active.reminderActivityRuntime = null;
        active.reminderDurableLocalRuntime = null;
        active.reminderOccurrenceFlush = null;
        mainRuntime.notification?.clearPresentation();
        active.interventionWindowController = null;
        active.focusWindowController = null;
        webPanelIpc.dispose();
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

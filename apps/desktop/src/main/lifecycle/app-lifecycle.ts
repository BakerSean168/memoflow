/**
 * Application Lifecycle Management
 *
 * Manages the complete lifecycle of the Electron application:
 * - app.whenReady() - Application ready, create window
 * - app.on('activate') - macOS reactivate
 * - app.on('window-all-closed') - All windows closed
 * - app.on('before-quit') - Cleanup before exit
 *
 * Desktop Profile 启动流程：
 * 1. 读取持久化 Profile 注册表（注册表为空时不创建任何身份）
 * 2. 每次启动、macOS 恢复与第二实例恢复都先进入 Profile Access（快速登录窗）；
 *    没有任何 Profile 会被自动打开，registered 亦不例外
 * 3. 用户在身份窗内选择/解锁后才打开主窗口；Profile 打开后独立恢复云端连接，
 *    不以 cloud session 控制本地准入
 *
 * @module lifecycle/app-lifecycle
 */

import { app, dialog } from 'electron';
import path from 'node:path';
import { getSharedPathResolver } from '../runtime-init';
import { DesktopLifecyclePreference } from './desktop-lifecycle-preference';
import { DesktopPerformanceSettings } from './desktop-performance-settings';
import { claimWindowsInstance } from './windows-instance';
import { SystemNoticeBridge } from './system-notice-bridge';
import { initializeDesktopFeatures } from '../desktop-features';
import { registerKeyboardHandlers } from '../ipc/keyboard-handlers';
import { registerSystemIpcHandlers } from '../ipc/system-handlers';
import type { DesktopMainRuntime } from '../desktop-main-runtime';
import type { WindowManager } from './window-manager';
import type { DesktopShutdownCoordinator } from './desktop-shutdown-coordinator';
import { createBeforeQuitHandler } from './before-quit-handler';
import { startupDiagnostics } from '../utils/startup-diagnostics';
import { createLogger } from '@memoflow/utils/logger';
import {
  resolveDesktopUpdateE2EConfig,
  runDesktopUpdateE2EHarness,
} from '../modules/desktop-update/runtime/desktop-update-e2e-harness';
const logger = createLogger('AppLifecycle');

/**
 * Handles the application 'ready' event.
 *
 * Profile Access is the only Desktop application gate.
 *
 * @param {() => Promise<void>} initializeApp - The application initialization function to be called.
 * @returns {Promise<void>} A promise that resolves when initialization is complete.
 */
async function handleAppReady(
  initializeApp: () => Promise<void>,
  getMainRuntime: () => DesktopMainRuntime,
  windowManager: WindowManager,
  lifecyclePreference: DesktopLifecyclePreference,
  systemNotices: SystemNoticeBridge,
  performance: DesktopPerformanceSettings,
): Promise<void> {
  // Application core initialization
  await initializeApp();

  const mainRuntime = getMainRuntime();
  const runtimeManager = mainRuntime.profileRuntimeManager;
  // #1078: consume durable deletion tombstones before any window (and therefore
  // any Session attached to a doomed partition) exists. This is the cold-start
  // phase that physically removes the partition directories a live process
  // cannot delete on Windows.
  const cleanupRecovery = await runtimeManager.recoverPendingCleanups();
  if (cleanupRecovery.attempted > 0) {
    logger.info('Consumed pending Profile deletion tombstones', cleanupRecovery);
  }
  registerKeyboardHandlers(() => runtimeManager.getActiveProfileResolver());

  // Profile Access is the startup gate. Local Profile access is the desktop
  // access gate; cloud authentication is optional and must never decide whether
  // local data can be opened. No Profile — registered included — is opened before
  // the user passes the identity window.
  //
  // Profile Access 是唯一启动正门：包括 registered 在内，没有任何 Profile 会在
  // 用户通过身份窗之前被自动打开。
  windowManager.setRuntimeManager(runtimeManager);
  const win = windowManager.createProfileAccessWindow();
  console.log('[Lifecycle] Desktop Profile access initialized');

  // Initialize desktop capabilities via the CapabilityRegistry (degradation-gated).
  // Each capability is constructed through its Electron-first factory; a failed
  // capability (tray/shortcut/auto-launch/notification) degrades to an unavailable
  // port instead of aborting startup.
  if (win) {
    const desktopFeaturesRuntime = await initializeDesktopFeatures({
      mainWindow: win,
      windowManager,
      lifecyclePreference,
      performance,
    });
    mainRuntime.setDesktopFeaturesRuntime(desktopFeaturesRuntime);

    // Notification capability is owned by the same registry; wire it into the runtime.
    mainRuntime.setNotification(desktopFeaturesRuntime.notification);
    console.log('[Lifecycle] Notification capability initialized');

    windowManager.setDesktopFeaturesRuntime(desktopFeaturesRuntime);
    // Hidden-start intent survives capability initialization: auto-enter may
    // still transition to the main window afterwards, and that window must
    // stay in the tray. Only a missing tray (no way back) or an explicit
    // user restore clears it (audit zone 5 finding 05).
    if (!desktopFeaturesRuntime.tray) {
      windowManager.setStartupHidden(false);
      windowManager.focusActiveWindow();
      // No native warning: the shell renders this through its own toast host.
      // main sends only the notice id, the renderer owns the localized text.
      if (process.platform === 'win32') {
        systemNotices.publish(win, { id: 'tray-unavailable' });
      }
    } else if (!(
      process.platform === 'win32' &&
      process.argv.includes('--hidden') &&
      lifecyclePreference.startHidden
    )) {
      windowManager.focusActiveWindow();
    }

    registerSystemIpcHandlers(
      desktopFeaturesRuntime.tray,
      desktopFeaturesRuntime.shortcut,
      desktopFeaturesRuntime.autolaunch,
      desktopFeaturesRuntime.startup,
      {
        performance,
        getManagedProcesses: () => runtimeManager.getManagedT3Processes(),
      },
    );
    console.log('[Lifecycle] System IPC handlers registered');

    console.log('[Lifecycle] Desktop features initialized');
  }

  const desktopUpdateE2EConfig = resolveDesktopUpdateE2EConfig({
    isPackaged: app.isPackaged,
    env: process.env,
  });
  if (desktopUpdateE2EConfig) {
    await runDesktopUpdateE2EHarness({
      config: desktopUpdateE2EConfig,
      currentVersion: app.getVersion(),
      update: mainRuntime.desktopUpdateCoordinator,
      install: mainRuntime.desktopUpdateInstallCoordinator,
      receiptStore: mainRuntime.desktopUpdateReceiptStore,
      quitVerifiedCandidate: () => app.quit(),
      failProcess: () => app.exit(1),
    });
  }

  // Restore through the identity gate even if a notification/auxiliary window
  // survives: reactivation never re-enters a Profile directly.
  let restoringWindow = false;
  app.on('activate', async () => {
    // A transition is not a dead shell: restoring the gate now would deactivate
    // the Profile it is opening. restoreActiveWindow folds this wake into a focus
    // once the transition settles and reports it as consumed.
    if (windowManager.restoreActiveWindow() || restoringWindow) return;
    restoringWindow = true;
    try {
      // Drop any in-memory Profile runtime so the gate is a real gate again:
      // selecting the same account must pass the gate before any data opens.
      await runtimeManager.deactivateProfile({ preserveSelection: true });
      windowManager.recoverIdentityEntry();
    } catch (error) {
      logger.error('Could not restore Desktop Profile gate', error);
      windowManager.recoverIdentityEntry();
    } finally {
      restoringWindow = false;
    }
  });
}

/**
 * Handles the 'window-all-closed' event.
 *
 * On macOS, the application stays active until explicitly quit.
 * On other platforms, the application quits.
 */
function handleWindowAllClosed(
  shouldAllowProcessExit: () => boolean,
  shouldKeepAlive: () => boolean = () => false,
): void {
  // macOS: Keep application active until explicitly quit. A hibernated tray
  // window keeps the unlocked Profile's services alive on every platform.
  if (process.platform !== 'darwin' && !shouldAllowProcessExit() && !shouldKeepAlive()) {
    app.quit();
  }
}

/**
 * Sets up security handlers to prevent unwanted window creation.
 *
 * Denies all new window requests from web contents.
 */
function setupSecurityHandlers(): void {
  app.on('web-contents-created', (_, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
}

/**
 * Ask the user how to proceed after a durability veto aborted the quit.
 *
 * Cancel keeps the application running with the Profile intact; Retry runs the
 * flush again. The native dialog is owned here (not in the shutdown handler) so
 * the lifecycle state machine remains transport-free and testable.
 */
async function requestDurableQuitRetry(): Promise<boolean> {
  const zh = app.getLocale().startsWith('zh');
  const { response } = await dialog.showMessageBox({
    type: 'warning',
    buttons: zh ? ['取消退出', '重试退出'] : ['Cancel', 'Retry quit'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: zh ? '暂时无法退出 MemoFlow' : 'MemoFlow cannot quit yet',
    message: zh ? '有提醒状态尚未保存。' : 'Some reminder state could not be saved.',
    detail: zh
      ? '重试退出，或取消并让 MemoFlow 继续运行；保存成功后可以再次退出。'
      : 'Retry quitting, or cancel to keep MemoFlow running so the data can be saved and you can quit again.',
  });
  return response === 1;
}

/**
 * Registers all application lifecycle event handlers.
 *
 * Sets up handlers for 'ready', 'window-all-closed', 'before-quit' events,
 * and configures security policies.
 *
 * @param {() => Promise<void>} initializeApp - The function to initialize the application logic.
 * @param {() => DesktopMainRuntime | null} getMainRuntime - Returns the main runtime (or null if not yet initialized).
 * @param {WindowManager} windowManager - The shared window manager instance.
 */
export function registerAppLifecycleHandlers(
  initializeApp: () => Promise<void>,
  getMainRuntime: () => DesktopMainRuntime | null,
  windowManager: WindowManager,
  shutdownCoordinator: DesktopShutdownCoordinator,
  performanceOverride?: DesktopPerformanceSettings,
): void {
  let startupComplete = false;
  let activationPending = false;
  const restore = () => {
    if (!startupComplete) {
      activationPending = true;
      return;
    }
    // A wake during a gate/session transition is folded into a focus once the
    // transition settles; emitting `activate` here would deactivate the Profile
    // that transition is opening.
    if (!windowManager.restoreActiveWindow()) app.emit('activate');
  };
  if (!claimWindowsInstance(app, restore)) return;
  const systemNotices = new SystemNoticeBridge();
  systemNotices.register();
  const preference = new DesktopLifecyclePreference(
    path.join(getSharedPathResolver().configDir, 'desktop-lifecycle.json'),
  );
  const performance =
    performanceOverride ??
    new DesktopPerformanceSettings(
      path.join(getSharedPathResolver().configDir, 'desktop-performance.json'),
    );
  if (typeof windowManager.configurePerformance === 'function')
    windowManager.configurePerformance(performance);
  windowManager.configureCloseBehavior(
    preference,
    () => shutdownCoordinator.shouldAllowProcessExit,
  );
  windowManager.setStartupHidden(
    process.platform === 'win32' && process.argv.includes('--hidden') && preference.startHidden,
  );

  // Create window when application is ready
  app
    .whenReady()
    .then(() => {
      startupDiagnostics.mark('electron-ready');
      return handleAppReady(
        initializeApp,
        getMainRuntime as () => DesktopMainRuntime,
        windowManager,
        preference,
        systemNotices,
        performance,
      );
    })
    .then(() => {
      startupComplete = true;
      if (activationPending) restore();
    })
    .catch((error) => {
      logger.error('App ready sequence failed', error);
      app.quit();
    });

  // Handle all windows closed
  app.on('window-all-closed', () =>
    handleWindowAllClosed(
      () => shutdownCoordinator.shouldAllowProcessExit,
      () =>
        typeof windowManager.hasHibernatedMainWindow === 'function' &&
        windowManager.hasHibernatedMainWindow(),
    ),
  );

  // Cleanup before quit. DesktopShutdownCoordinator owns destructive cleanup;
  // this bridge owns only the normal Electron quit terminal action.
  const beforeQuitHandler = createBeforeQuitHandler(shutdownCoordinator, () => app.quit(), {
    requestRetry: requestDurableQuitRetry,
  });
  app.on('before-quit', (event) => {
    void beforeQuitHandler(event).catch((error) => {
      logger.error('Before-quit shutdown coordination failed', error);
      // A failed durability barrier must never be bypassed from the error
      // boundary: keep the process (and its in-memory due facts) alive.
    });
  });

  // Set security handlers
  setupSecurityHandlers();
}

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

import { app } from 'electron';
import path from 'node:path';
import { getSharedPathResolver } from '../runtime-init';
import { DesktopLifecyclePreference } from './desktop-lifecycle-preference';
import { claimWindowsInstance } from './windows-instance';
import { SystemNoticeBridge } from './system-notice-bridge';
import { initializeDesktopFeatures } from '../desktop-features';
import { registerKeyboardHandlers } from '../ipc/keyboard-handlers';
import { registerSystemIpcHandlers } from '../ipc/system-handlers';
import type { DesktopMainRuntime } from '../desktop-main-runtime';
import type { WindowManager } from './window-manager';
import type { DesktopShutdownCoordinator } from './desktop-shutdown-coordinator';
import { createBeforeQuitHandler } from './before-quit-handler';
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
    });
    mainRuntime.setDesktopFeaturesRuntime(desktopFeaturesRuntime);

    // Notification capability is owned by the same registry; wire it into the runtime.
    mainRuntime.setNotification(desktopFeaturesRuntime.notification);
    console.log('[Lifecycle] Notification capability initialized');

    windowManager.setDesktopFeaturesRuntime(desktopFeaturesRuntime);
    windowManager.setStartupHidden(false);
    if (!desktopFeaturesRuntime.tray) {
      windowManager.focusActiveWindow();
      // No native warning: the shell renders this through its own toast host.
      // main sends only the notice id, the renderer owns the localized text.
      if (process.platform === 'win32') {
        systemNotices.publish(win, { id: 'tray-unavailable' });
      }
    } else if (
      !(
        process.platform === 'win32' &&
        process.argv.includes('--hidden') &&
        lifecyclePreference.startHidden
      )
    ) {
      windowManager.focusActiveWindow();
    }

    registerSystemIpcHandlers(
      desktopFeaturesRuntime.tray,
      desktopFeaturesRuntime.shortcut,
      desktopFeaturesRuntime.autolaunch,
      desktopFeaturesRuntime.startup,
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
    // focusActiveWindow rejects a hidden workspace whose runtime is gone; never
    // treat that stale window as a recovered surface.
    if (windowManager.focusActiveWindow() || restoringWindow) return;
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
function handleWindowAllClosed(): void {
  // macOS: Keep application active until explicitly quit
  if (process.platform !== 'darwin') {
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
): void {
  let startupComplete = false;
  let activationPending = false;
  const restore = () => {
    if (!startupComplete) {
      activationPending = true;
      return;
    }
    if (!windowManager.focusActiveWindow()) app.emit('activate');
  };
  if (!claimWindowsInstance(app, restore)) return;
  const systemNotices = new SystemNoticeBridge();
  systemNotices.register();
  const preference = new DesktopLifecyclePreference(
    path.join(getSharedPathResolver().configDir, 'desktop-lifecycle.json'),
  );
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
    .then(() =>
      handleAppReady(
        initializeApp,
        getMainRuntime as () => DesktopMainRuntime,
        windowManager,
        preference,
        systemNotices,
      ),
    )
    .then(() => {
      startupComplete = true;
      if (activationPending) restore();
    })
    .catch((error) => {
      logger.error('App ready sequence failed', error);
      app.quit();
    });

  // Handle all windows closed
  app.on('window-all-closed', handleWindowAllClosed);

  // Cleanup before quit. DesktopShutdownCoordinator owns destructive cleanup;
  // this bridge owns only the normal Electron quit terminal action.
  const beforeQuitHandler = createBeforeQuitHandler(shutdownCoordinator, () => app.quit());
  app.on('before-quit', (event) => {
    void beforeQuitHandler(event).catch((error) => {
      logger.error('Before-quit shutdown coordination failed', error);
      if (!shutdownCoordinator.shouldAllowProcessExit) {
        try {
          shutdownCoordinator.beginTerminalExit('normal-quit');
        } catch {
          // If another shutdown reason owns the process, do not bypass it.
          return;
        }
      }
      app.quit();
    });
  });

  // Set security handlers
  setupSecurityHandlers();
}

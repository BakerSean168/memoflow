/**
 * Window Manager - 窗口管理器
 *
 * 管理 Desktop 应用的多窗口系统：
 * - Profile Access 身份窗口
 * - 主窗口（完整应用）
 *
 * 启动先进入 Profile Access，用户选择并解锁账户后才打开主窗口。
 * 云端 session 在 Profile 打开后独立恢复；工作区内显式切换 registered
 * Profile 仍复用现有切换路径，不属于启动自动直入。
 */

import { getProfilePartition } from '../profile/profile-partition';
import { BrowserWindow, ipcMain, app } from 'electron';
import path from 'path';
import { z } from 'zod';
import { fileURLToPath } from 'url';
import {
  RendererEventChannels,
  WindowChannels,
  ProfileIdSchema,
  ProfileAccessHeightSchema,
  PROFILE_ACCESS_BASE_HEIGHT,
} from '@memoflow/desktop-contracts';
import { fail, ok } from '@memoflow/transport-contracts/result';
import { createLogger } from '@memoflow/utils/logger';
import { applyWindowChromeTheme, createNativeWindowChromeOptions } from './desktop-chrome';
import { hasAttachedChildViews, startT3LayoutWake } from './t3-layout-wake';
import type { DesktopChromeTheme } from './desktop-chrome';
import { hasResolvedPreload, resolvePreloadPath } from '../utils/resolve-preload-path';
import { resolveWindowIconPath } from '../utils/app-icon';
import type { DesktopFeaturesRuntime } from '../desktop-features';
import { getDesktopDevServerUrlOrDefault, usesDesktopViteDevServer } from '../utils';
import { WindowStateManager } from '../modules/window';
import { getSharedPathResolver } from '../runtime-init';
import type { DesktopProfileRuntimeManager } from '../profile';
import type { DesktopLifecyclePreference } from './desktop-lifecycle-preference';
import type { DesktopPerformanceSettings } from './desktop-performance-settings';
import { registerMemoryWebContents } from '../utils/memory-process-registry';
import { attachRendererHealthDiagnostics } from '../utils/renderer-diagnostics';
import { startupDiagnostics } from '../utils/startup-diagnostics';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const logger = createLogger('WindowManager');

/** Retry delay after a transient sleep-guard rejection while the window stays hidden. */
export const TRAY_SLEEP_RETRY_MS = 60_000;

// ============ Types ============

export interface WindowManagerConfig {
  /** 预加载脚本路径 */
  preloadPath?: string;
  /** 开发服务器 URL */
  devServerUrl?: string;
  /** 是否为开发模式 */
  isDev?: boolean;
}

export type WindowType = 'profile-access' | 'main';

interface WindowControlsState {
  isMaximized: boolean;
  isMinimizable: boolean;
  isMaximizable: boolean;
  isClosable: boolean;
}

// ============ Window Manager ============

/**
 * 窗口管理器
 *
 * 负责创建和管理登录窗口、主窗口，处理窗口间切换
 */
export class WindowManager {
  private profileAccessWindow: BrowserWindow | null = null;
  private mainWindow: BrowserWindow | null = null;

  private readonly config: Required<WindowManagerConfig>;
  private isTransitioning = false;
  private pendingRestoreAfterTransition = false;
  /** Windows whose renderer already reported ready-to-show. */
  private readonly readyWindows = new WeakSet<BrowserWindow>();
  private profileNavigationPending = false;
  private activeMainProfileId: string | null = null;
  private profileAccessWindowStateManager: WindowStateManager | null = null;
  private mainWindowStateManager: WindowStateManager | null = null;
  private runtimeManager: DesktopProfileRuntimeManager | null = null;
  private desktopFeaturesRuntime: DesktopFeaturesRuntime | null = null;
  private startupHidden = false;
  setStartupHidden(hidden: boolean): void {
    this.startupHidden = hidden;
  }

  /**
   * True while the login gate was opened from a live session ("Add account").
   * That session window is kept hidden so closing the gate returns to it.
   */
  private returnToActiveSessionOnGateClose = false;

  private allowProcessExit = () => false;
  private cleaningUp = false;
  private lifecyclePreference: DesktopLifecyclePreference | null = null;
  private performance: DesktopPerformanceSettings | null = null;
  private disposePerformance: (() => void) | undefined;
  private traySleepTimer: ReturnType<typeof setTimeout> | undefined;
  private traySleepGeneration = 0;
  private traySleepCheck: Promise<void> | undefined;
  private traySleepHiddenSince: number | null = null;
  private hibernatedMain: { profileId: string; stateFilePath: string } | null = null;
  private hibernatingProfileId: string | null = null;
  private mainWindowStatePath: string | null = null;
  private sleepReadiness = new WeakMap<BrowserWindow, boolean>();
  private sleepGuard: (() => Promise<boolean>) | null = null;
  /** Stops the heartbeat that nudges the shell behind a native T3 view. */
  private stopT3LayoutWake: (() => void) | null = null;
  /** Polls the main window's content view for attached child views. */
  private childrenWatch: ReturnType<typeof setInterval> | undefined;

  constructor(config: WindowManagerConfig = {}) {
    const preloadPath = config.preloadPath || resolvePreloadPath(__dirname);

    this.config = {
      preloadPath,
      devServerUrl: config.devServerUrl || getDesktopDevServerUrlOrDefault(),
      isDev: config.isDev ?? usesDesktopViteDevServer(),
    };

    if (!hasResolvedPreload(__dirname)) {
      logger.error('Resolved preload script does not exist', {
        preloadPath: this.config.preloadPath,
        currentDir: __dirname,
      });
    } else {
      logger.info('Resolved preload script', { preloadPath: this.config.preloadPath });
    }

    this.registerIpcHandlers();
  }

  /**
   * Set the runtime manager instance. Must be called before any Profile is
   * activated; window transitions consult it for the active Profile identity.
   */
  setRuntimeManager(manager: DesktopProfileRuntimeManager): void {
    this.runtimeManager = manager;
  }

  setDesktopFeaturesRuntime(runtime: DesktopFeaturesRuntime | null): void {
    this.desktopFeaturesRuntime = runtime;
  }

  configurePerformance(settings: DesktopPerformanceSettings): void {
    this.disposePerformance?.();
    this.performance = settings;
    this.disposePerformance = settings.subscribe(() => this.rescheduleTraySleep());
    this.rescheduleTraySleep();
  }

  /** Optional guard that confirms native T3 pages hold no draft/approval/upload. */
  setSleepGuard(guard: () => Promise<boolean>): void {
    this.sleepGuard = guard;
  }

  hasHibernatedMainWindow(): boolean {
    return this.hibernatedMain !== null;
  }

  private clearTraySleepTimer(): void {
    if (this.traySleepTimer) clearTimeout(this.traySleepTimer);
    this.traySleepTimer = undefined;
  }

  private cancelTraySleep(): void {
    this.traySleepGeneration += 1;
    this.clearTraySleepTimer();
    this.traySleepHiddenSince = null;
  }

  private traySleepHiddenMs(): number | undefined {
    if (this.traySleepHiddenSince === null) return undefined;
    return Math.max(0, Date.now() - this.traySleepHiddenSince);
  }

  private logTraySleepSkip(reason: string, extra: Record<string, unknown> = {}): void {
    logger.info('Tray sleep skipped', {
      reason,
      profileId: this.activeMainProfileId,
      policy: this.performance?.policy,
      hiddenMs: this.traySleepHiddenMs(),
      ...extra,
    });
  }

  private traySleepBlockReason(target: {
    window: BrowserWindow;
    profileId: string;
    stateFilePath: string;
  }): string | null {
    if (this.cleaningUp) return 'cleaning-up';
    if (this.isTransitioning) return 'transitioning';
    if (this.allowProcessExit()) return 'exiting';
    const timings = this.performance?.snapshot.timings;
    if (!timings) return 'policy-unavailable';
    if (timings.traySleepMs <= 0) return 'policy-disabled';
    if (this.mainWindow !== target.window || target.window.isDestroyed()) return 'window-changed';
    if (target.window.isVisible()) return 'visible';
    if (
      this.activeMainProfileId !== target.profileId ||
      this.mainWindowStatePath !== target.stateFilePath ||
      this.runtimeManager?.getActiveProfileId() !== target.profileId
    ) {
      return 'profile-changed';
    }
    if (this.profileAccessWindow && !this.profileAccessWindow.isDestroyed()) {
      return 'identity-gate-open';
    }
    if (this.sleepReadiness.get(target.window) !== true) return 'shell-dirty';
    return null;
  }

  private scheduleTraySleep(options: { retry?: boolean } = {}): void {
    this.traySleepGeneration += 1;
    this.clearTraySleepTimer();
    const timings = this.performance?.snapshot.timings;
    if (!timings || timings.traySleepMs <= 0) {
      this.logTraySleepSkip(timings ? 'policy-disabled' : 'policy-unavailable');
      return;
    }
    if (this.cleaningUp) return this.logTraySleepSkip('cleaning-up');
    if (this.isTransitioning) return this.logTraySleepSkip('transitioning');
    if (this.allowProcessExit()) return this.logTraySleepSkip('exiting');
    const window = this.mainWindow;
    if (!window || window.isDestroyed()) return this.logTraySleepSkip('no-window');
    if (window.isVisible()) return this.logTraySleepSkip('visible');
    const profileId = this.activeMainProfileId;
    const stateFilePath = this.mainWindowStatePath;
    if (!profileId || !stateFilePath) return this.logTraySleepSkip('no-profile');
    if (this.runtimeManager?.getActiveProfileId() !== profileId) {
      return this.logTraySleepSkip('profile-changed');
    }
    if (this.profileAccessWindow && !this.profileAccessWindow.isDestroyed()) {
      return this.logTraySleepSkip('identity-gate-open');
    }
    if (this.sleepReadiness.get(window) !== true) return this.logTraySleepSkip('shell-dirty');
    if (this.traySleepHiddenSince === null) this.traySleepHiddenSince = Date.now();
    const delayMs = options.retry
      ? Math.min(timings.traySleepMs, TRAY_SLEEP_RETRY_MS)
      : timings.traySleepMs;
    logger.info('Tray sleep scheduled', {
      profileId,
      policy: this.performance?.policy,
      delayMs,
      retry: options.retry === true,
      hiddenMs: this.traySleepHiddenMs(),
    });
    this.traySleepTimer = setTimeout(() => {
      this.traySleepTimer = undefined;
      void this.tryHibernateMainWindow();
    }, delayMs);
    this.traySleepTimer.unref?.();
  }

  private rescheduleTraySleep(): void {
    const timings = this.performance?.snapshot.timings;
    const hiddenMs = this.traySleepHiddenMs();
    if (!timings || timings.traySleepMs <= 0) {
      this.cancelTraySleep();
      this.logTraySleepSkip(timings ? 'policy-disabled' : 'policy-unavailable', { hiddenMs });
      return;
    }
    const window = this.mainWindow;
    if (window && !window.isDestroyed() && !window.isVisible()) this.scheduleTraySleep();
    else this.cancelTraySleep();
  }

  private async tryHibernateMainWindow(): Promise<void> {
    if (this.traySleepCheck) {
      this.logTraySleepSkip('check-in-flight');
      return;
    }
    const check = this.runTraySleepCheck();
    this.traySleepCheck = check;
    try {
      await check;
    } finally {
      if (this.traySleepCheck === check) this.traySleepCheck = undefined;
    }
  }

  private async runTraySleepCheck(): Promise<void> {
    const generation = this.traySleepGeneration;
    const window = this.mainWindow;
    const profileId = this.activeMainProfileId;
    const stateFilePath = this.mainWindowStatePath;
    if (!window || window.isDestroyed()) return this.logTraySleepSkip('no-window');
    if (!profileId || !stateFilePath) return this.logTraySleepSkip('no-profile');
    const target = { window, profileId, stateFilePath };
    const blockedBefore = this.traySleepBlockReason(target);
    if (blockedBefore) return this.logTraySleepSkip(blockedBefore);
    const guard = this.sleepGuard;
    if (guard) {
      let safe = false;
      let failed = false;
      try {
        safe = (await guard()) === true;
      } catch {
        safe = false;
        failed = true;
      }
      if (generation !== this.traySleepGeneration) return this.logTraySleepSkip('cancelled');
      if (!safe) {
        const reason = failed ? 'guard-error' : 'guard-rejected';
        const blockedAfter = this.traySleepBlockReason(target);
        if (blockedAfter) return this.logTraySleepSkip(reason, { blockedBy: blockedAfter });
        const timings = this.performance?.snapshot.timings;
        const retryInMs = timings ? Math.min(timings.traySleepMs, TRAY_SLEEP_RETRY_MS) : 0;
        this.logTraySleepSkip(reason, { retryInMs });
        this.scheduleTraySleep({ retry: true });
        return;
      }
    }
    if (generation !== this.traySleepGeneration) return this.logTraySleepSkip('cancelled');
    const blockedAfter = this.traySleepBlockReason(target);
    if (blockedAfter) return this.logTraySleepSkip(blockedAfter);
    const hiddenMs = this.traySleepHiddenMs();
    const policy = this.performance?.policy;
    const delayMs = this.performance?.snapshot.timings.traySleepMs;
    this.cancelTraySleep();
    this.hibernatedMain = { profileId, stateFilePath };
    this.hibernatingProfileId = profileId;
    logger.info('Releasing idle main window to tray sleep', {
      profileId,
      policy,
      delayMs,
      hiddenMs,
    });
    window.destroy();
  }

  private restoreHibernatedMainWindow(): boolean {
    const hibernated = this.hibernatedMain;
    if (!hibernated) return false;
    if (this.runtimeManager?.getActiveProfileId() !== hibernated.profileId) {
      this.hibernatedMain = null;
      return false;
    }
    this.hibernatedMain = null;
    this.startupHidden = false;
    const window = this.createMainWindow(hibernated.profileId, hibernated.stateFilePath);
    this.desktopFeaturesRuntime?.bindWindow(window);
    const reveal = () => {
      if (
        window.isDestroyed() ||
        this.mainWindow !== window ||
        this.runtimeManager?.getActiveProfileId() !== hibernated.profileId
      )
        return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    };
    if (this.readyWindows.has(window)) reveal();
    else window.once('ready-to-show', reveal);
    return true;
  }

  configureCloseBehavior(
    preference: DesktopLifecyclePreference,
    allowProcessExit: () => boolean,
  ): void {
    this.lifecyclePreference = preference;
    this.allowProcessExit = allowProcessExit;
  }

  canNavigateToMainWindow(): boolean {
    return (
      !this.isTransitioning &&
      !!this.mainWindow &&
      !this.mainWindow.isDestroyed() &&
      this.runtimeManager?.getActiveProfileId() === this.activeMainProfileId
    );
  }

  /** True while a gate/session transition owns the foreground. */
  isWindowTransitionPending(): boolean {
    return this.isTransitioning;
  }

  /**
   * Wake the shell from the tray, a global shortcut or a second instance.
   *
   * A transition has no stable window to reveal yet. Falling through to the
   * `activate` recovery while the gate/session swap is in flight would deactivate
   * the Profile that is being opened and throw the user back to the login gate, so
   * the wake is folded into a focus once the transition settles. Returning true
   * tells the caller the wake was consumed and must not escalate to `activate`.
   */
  restoreActiveWindow(): boolean {
    if (this.isTransitioning) {
      this.pendingRestoreAfterTransition = true;
      return true;
    }
    return this.focusActiveWindow();
  }

  /** Restore only the current gate/window; never a renderer from an outgoing Profile. */
  focusActiveWindow(): boolean {
    if (this.isTransitioning) return false;
    if (!this.mainWindow && this.hibernatedMain) {
      if (!this.restoreHibernatedMainWindow()) return false;
      this.cancelTraySleep();
      return true;
    }
    const window = this.getActiveWindow();
    if (!window || window.isDestroyed()) return false;
    if (this.mainWindow && this.runtimeManager?.getActiveProfileId() !== this.activeMainProfileId)
      return false;
    // An explicit restore ends hidden startup; later transitions show normally.
    this.startupHidden = false;
    this.cancelTraySleep();
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return true;
  }

  // ============ Window Creation ============

  /**
   * 创建 Profile Access 窗口
   */
  createProfileAccessWindow(
    targetProfileId?: string,
    interactive = true,
    view?: 'login',
  ): BrowserWindow {
    if (this.profileAccessWindow && !this.profileAccessWindow.isDestroyed()) {
      this.profileAccessWindow.setEnabled(interactive);
      this.profileAccessWindow.focus();
      return this.profileAccessWindow;
    }

    logger.info('Creating Profile Access window');
    this.profileAccessWindowStateManager = new WindowStateManager('profile-access', {
      defaultWidth: 1024,
      defaultHeight: 640,
      // Pre-#785 installs persisted the old 420×580 gate; clamp it up so an
      // upgrade lands on the v3 skeleton instead of the retired one.
      minimumWidth: 1024,
      minimumHeight: 640,
      stateFilePath: getSharedPathResolver().profileAccessWindowStatePath,
    });

    const profileAccessState = this.profileAccessWindowStateManager;

    this.profileAccessWindow = new BrowserWindow({
      width: profileAccessState.width,
      height: profileAccessState.height,
      x: profileAccessState.x,
      y: profileAccessState.y,
      resizable: false,
      maximizable: false,
      minimizable: true,
      fullscreenable: false,
      autoHideMenuBar: true,
      title: '',
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: this.config.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        partition: this.getShellPartition(),
      },
      icon: resolveWindowIconPath(),
      show: false,
    });

    this.profileAccessWindow.setEnabled(interactive);
    this.profileAccessWindow.setMenuBarVisibility(false);
    this.profileAccessWindow.removeMenu();

    const releaseProfileAccessMemory = registerMemoryWebContents(
      this.profileAccessWindow.webContents as unknown as Parameters<
        typeof registerMemoryWebContents
      >[0],
      'business-ui',
      'profile-access',
    );
    this.attachWindowDiagnostics(this.profileAccessWindow, 'profile-access');
    this.attachWindowControlStateSync(this.profileAccessWindow);
    this.profileAccessWindowStateManager.manage(this.profileAccessWindow);
    // The registration state grows the window; that height is layout, never the
    // persisted one, so the next launch opens on the base skeleton.
    this.profileAccessWindowStateManager.pinHeight(PROFILE_ACCESS_BASE_HEIGHT);

    // Capture startup intent: capability initialization can finish before this renderer is ready.
    const showProfileAccessOnReady = !this.startupHidden;
    const createdProfileAccessWindow = this.profileAccessWindow;
    // 准备好后显示
    createdProfileAccessWindow.once('ready-to-show', () => {
      this.readyWindows.add(createdProfileAccessWindow);
      if (showProfileAccessOnReady) this.profileAccessWindow?.show();
      logger.info('Profile Access window shown');
    });

    this.loadWindowContent(
      this.profileAccessWindow,
      targetProfileId
        ? `/profile-access?profileId=${encodeURIComponent(targetProfileId)}`
        : view === 'login'
          ? '/profile-access?view=login'
          : '/profile-access',
    );

    if (this.config.isDev) {
      this.profileAccessWindow.webContents.openDevTools({ mode: 'detach' });
    }

    // 窗口关闭事件
    this.profileAccessWindow.on('closed', () => {
      releaseProfileAccessMemory();
      this.profileAccessWindowStateManager?.unmanage();
      this.profileAccessWindowStateManager = null;
      this.profileAccessWindow = null;
      // An authorized terminal quit owns window teardown: closing the gate
      // must not return to a preserved session or recreate a replacement gate.
      if (this.cleaningUp || this.allowProcessExit()) return;

      const returnToSession = this.returnToActiveSessionOnGateClose;
      this.returnToActiveSessionOnGateClose = false;

      // Cancelling "Add account" returns to the session that opened the gate,
      // but only while that renderer still owns the active runtime. A failed
      // activation (or a late login result) leaves it stale; destroy it instead
      // of hiding the user behind a window whose data no longer matches.
      if (returnToSession) {
        if (this.hasActiveSession()) {
          this.desktopFeaturesRuntime?.bindWindow(this.mainWindow!);
          this.focusMainWindow();
          return;
        }
        this.recoverIdentityEntry();
        return;
      }

      // 如果没有主窗口且不是在切换过程中，退出应用
      if (!this.mainWindow && !this.isTransitioning) {
        app.quit();
      }
    });

    return this.profileAccessWindow;
  }

  /**
   * 创建主窗口
   */
  createMainWindow(profileId: string, stateFilePath: string): BrowserWindow {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.focus();
      return this.mainWindow;
    }

    logger.info('Creating main window');
    this.activeMainProfileId = profileId;
    this.mainWindowStatePath = stateFilePath;
    this.hibernatedMain = null;
    this.hibernatingProfileId = null;
    this.mainWindowStateManager = new WindowStateManager('main', {
      defaultWidth: 1200,
      defaultHeight: 800,
      stateFilePath,
    });
    const mainState = this.mainWindowStateManager;

    this.mainWindow = new BrowserWindow({
      width: mainState.width,
      height: mainState.height,
      minWidth: 900,
      minHeight: 600,
      x: mainState.x,
      y: mainState.y,
      ...createNativeWindowChromeOptions(),
      webPreferences: {
        preload: this.config.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        partition: getProfilePartition(profileId),
      },
      icon: resolveWindowIconPath(),
      show: false,
    });

    this.mainWindow.setMenuBarVisibility(false);
    this.mainWindow.removeMenu();

    const releaseMainMemory = registerMemoryWebContents(
      this.mainWindow.webContents as unknown as Parameters<typeof registerMemoryWebContents>[0],
      'business-ui',
      'main',
    );
    this.sleepReadiness.set(this.mainWindow, false);
    this.attachWindowDiagnostics(this.mainWindow, 'main');
    // A child view is attached by the IPC handler (ContentView has no add
    // event), so poll the main window's children on the same cadence the
    // heartbeat uses: start when one is attached, stop when they are all gone.
    const created = this.mainWindow;
    const childWatch = setInterval(() => {
      const win = this.mainWindow;
      if (this.cleaningUp || !win || win !== created || win.isDestroyed()) {
        this.stopT3LayoutWake?.();
        this.stopT3LayoutWake = null;
        return clearInterval(childWatch);
      }
      if (hasAttachedChildViews(win)) this.syncT3LayoutWake(win);
      else if (this.stopT3LayoutWake) {
        this.stopT3LayoutWake();
        this.stopT3LayoutWake = null;
      }
    }, 500);
    childWatch.unref?.();
    clearInterval(this.childrenWatch);
    this.childrenWatch = childWatch;
    this.attachWindowControlStateSync(this.mainWindow);
    this.mainWindowStateManager.manage(this.mainWindow);

    // 准备好后显示
    const createdMainWindow = this.mainWindow;
    createdMainWindow.once('ready-to-show', () => {
      this.readyWindows.add(createdMainWindow);
      // The runtime may have switched while this renderer was loading. A window
      // whose Profile is no longer active must never become visible.
      if (this.runtimeManager?.getActiveProfileId() !== profileId) return;
      if (!this.startupHidden) this.mainWindow?.show();
      logger.info('Main window shown');
    });

    // Short hide restores immediately; timer is cancelled as soon as the window returns.
    createdMainWindow.on('show', () => this.cancelTraySleep());
    createdMainWindow.on('focus', () => this.cancelTraySleep());
    createdMainWindow.on('hide', () => this.scheduleTraySleep());

    // 加载主页面
    this.loadWindowContent(this.mainWindow, '/');

    // 开发模式打开 DevTools 并支持 F5 / Ctrl+R 刷新渲染层
    if (this.config.isDev) {
      this.mainWindow.webContents.openDevTools({ mode: 'detach' });
      this.mainWindow.webContents.on('before-input-event', (event, input) => {
        if (input.type !== 'keyDown') return;
        const isRefresh =
          input.key === 'F5' ||
          ((input.control || input.meta) && !input.alt && input.key.toLowerCase() === 'r');
        if (!isRefresh) return;
        event.preventDefault();
        if (input.shift) {
          this.mainWindow?.webContents.reloadIgnoringCache();
        } else {
          this.mainWindow?.webContents.reload();
        }
      });
    }

    this.mainWindow.on('close', (event) => {
      if (process.platform !== 'win32' || this.cleaningUp || this.allowProcessExit()) return;
      event.preventDefault();
      if (
        !this.isTransitioning &&
        this.lifecyclePreference?.closeToTray &&
        this.desktopFeaturesRuntime?.tray
      ) {
        this.mainWindow?.hide();
        this.scheduleTraySleep();
      } else {
        // Quit through the shared cleanup owner even when auxiliary windows remain open.
        app.quit();
      }
    });
    this.mainWindow.on('query-session-end', (event) => {
      event.preventDefault();
      app.quit();
    });

    // 窗口关闭事件
    this.mainWindow.on('closed', () => {
      releaseMainMemory();
      this.stopT3LayoutWake?.();
      this.stopT3LayoutWake = null;
      clearInterval(this.childrenWatch);
      this.childrenWatch = undefined;
      this.cancelTraySleep();
      const wasHibernating =
        this.activeMainProfileId !== null && this.hibernatingProfileId === this.activeMainProfileId;
      if (wasHibernating) this.hibernatingProfileId = null;
      else this.hibernatedMain = null;
      this.mainWindowStateManager?.unmanage();
      this.mainWindowStateManager = null;
      this.mainWindow = null;
      this.mainWindowStatePath = null;
      this.activeMainProfileId = null;
    });

    return this.mainWindow;
  }

  // ============ Window Transition ============

  /**
   * 本地 Profile 打开后切换到主窗口
   */
  async transitionToMainWindow(profileId: string, stateFilePath: string): Promise<boolean> {
    if (this.isTransitioning) {
      logger.warn('Already transitioning');
      return false;
    }
    // The activated runtime, not the renderer, owns this transition. A stale
    // result from an earlier selection must never open a window over another
    // Profile's live renderer.
    if (this.runtimeManager?.getActiveProfileId() !== profileId) {
      logger.warn('Refusing main window transition for an inactive Profile', { profileId });
      return false;
    }
    if (
      this.mainWindow &&
      !this.mainWindow.isDestroyed() &&
      this.activeMainProfileId !== profileId &&
      !this.returnToActiveSessionOnGateClose
    ) {
      logger.warn('Refusing main window transition over another Profile window', {
        profileId,
        activeMainProfileId: this.activeMainProfileId,
      });
      return false;
    }

    this.isTransitioning = true;
    this.cancelTraySleep();
    logger.info('Transitioning from Profile Access to main window');

    try {
      // A window kept for a cancelled "Add account" gate belongs to the outgoing
      // Profile; a newly opened Profile must never adopt that renderer.
      if (this.returnToActiveSessionOnGateClose) {
        const preserved = this.mainWindow;
        if (preserved && !preserved.isDestroyed()) {
          preserved.destroy();
        }
        this.returnToActiveSessionOnGateClose = false;
      }
      this.hibernatedMain = null;

      // 1. 创建主窗口（先不显示）
      const mainWin = this.createMainWindow(profileId, stateFilePath);

      // 2. 等待主窗口准备好。A renderer that closed, failed to load or crashed
      // must release the transition instead of holding isTransitioning forever.
      const ready = await this.awaitWindowReady(mainWin);
      if (!ready || mainWin.isDestroyed()) {
        // The gate is still the live surface, so a dead workspace renderer is
        // removed instead of staying hidden behind it. The caller rolls the
        // Profile back and the user retries from the gate.
        logger.warn('Main window did not become ready; releasing the transition', { profileId });
        if (!mainWin.isDestroyed()) mainWin.destroy();
        return false;
      }

      // 3. The runtime may have switched while the renderer was loading. Showing
      // that window would pair A's data surface with B's active runtime, so the
      // late commit is discarded and rolled back by the caller.
      if (mainWin.isDestroyed() || this.runtimeManager?.getActiveProfileId() !== profileId) {
        logger.warn('Discarding main window transition; its Profile is no longer active', {
          profileId,
          activeProfileId: this.runtimeManager?.getActiveProfileId() ?? null,
        });
        if (!mainWin.isDestroyed()) mainWin.destroy();
        return false;
      }

      startupDiagnostics.mark('first-screen-usable', {
        hiddenStartup: this.startupHidden,
      });

      // 4. 显示主窗口
      if (!this.startupHidden) mainWin.show();
      this.desktopFeaturesRuntime?.bindWindow(mainWin);

      // Close the outgoing renderer before accepting another Profile transition.
      if (this.profileAccessWindow && !this.profileAccessWindow.isDestroyed())
        this.profileAccessWindow.close();

      logger.info('Transition complete');
      return true;
    } finally {
      this.isTransitioning = false;
      this.flushPendingRestore();
    }
  }

  /**
   * 关闭本地 Profile 后切换到 Profile Access 窗口
   *
   * A non-preserving transition has to retire the outgoing Profile before its
   * renderer is destroyed. If the deactivation hook vetoes (for example an
   * occurrence flush failed), the old main window is kept so the user can retry
   * instead of leaving an orphan runtime behind a dead window.
   */
  async transitionToProfileAccessWindow(
    targetProfileId?: string,
    interactive = true,
    view?: 'login',
  ): Promise<boolean> {
    if (this.isTransitioning) {
      logger.warn('Already transitioning');
      return false;
    }

    this.isTransitioning = true;
    logger.info('Transitioning from main to Profile Access window');

    // "Add account" opens the login gate over a live session. Cancelling that gate
    // must return to the session window, so it is hidden but kept — together with
    // its running scheduler. The lock/sign-out transitions still tear the session
    // down and keep the existing quit-on-close behavior.
    const preserveActiveSession = view === 'login' && !targetProfileId && this.hasActiveSession();

    try {
      this.cancelTraySleep();
      if (!preserveActiveSession) {
        this.hibernatedMain = null;
        if (!this.runtimeManager) {
          if (this.mainWindow && !this.mainWindow.isDestroyed()) {
            logger.warn('Cannot retire the active Profile without a runtime manager');
            return false;
          }
        } else {
          try {
            await this.runtimeManager.deactivateProfile();
          } catch (error) {
            logger.warn('Profile Access transition refused; keeping the active session', {
              error,
            });
            return false;
          }
        }
      }

      this.mainWindow?.hide();
      this.returnToActiveSessionOnGateClose = preserveActiveSession;
      const profileAccessWindow = this.createProfileAccessWindow(
        targetProfileId,
        interactive,
        view,
      );
      // Destroy the old renderer only after its Profile has been deactivated.
      if (!preserveActiveSession) this.mainWindow?.destroy();

      // 2. 等待 Profile Access 窗口准备好
      const ready = await this.awaitWindowReady(profileAccessWindow);
      if (!ready || profileAccessWindow.isDestroyed()) {
        logger.warn('Profile Access window did not become ready; releasing the transition');
        return false;
      }

      // 3. 显示 Profile Access 窗口
      if (!this.startupHidden) profileAccessWindow.show();
      this.desktopFeaturesRuntime?.bindWindow(profileAccessWindow);

      logger.info('Transition complete');
      return true;
    } finally {
      this.isTransitioning = false;
      this.flushPendingRestore();
    }
  }

  /**
   * Resolve when the window's renderer reports `ready-to-show`, or when it can no
   * longer become ready (closed, failed to load, renderer gone).
   *
   * The transition awaits this before showing the incoming window; without the
   * failure paths a crashed renderer would hold `isTransitioning` forever and the
   * tray, shortcuts and second instance could never restore any window.
   */
  private awaitWindowReady(window: BrowserWindow): Promise<boolean> {
    if (window.isDestroyed()) return Promise.resolve(false);
    if (this.readyWindows.has(window) || window.isVisible()) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ready: boolean) => {
        if (settled) return;
        settled = true;
        window.removeListener('closed', onClosed);
        window.removeListener('ready-to-show', onReady);
        if (!window.isDestroyed()) {
          window.webContents.removeListener('did-fail-load', onLoadFailure);
          window.webContents.removeListener('render-process-gone', onRendererGone);
        }
        resolve(ready);
      };
      const onClosed = () => finish(false);
      const onReady = () => finish(true);
      // Only the top-level document decides readiness. -3 (ERR_ABORTED) is the
      // previous load being superseded, not a terminal failure: the renderer can
      // still reach ready-to-show.
      const onLoadFailure = (
        _event: unknown,
        errorCode: number,
        _description: string,
        _url: string,
        isMainFrame: boolean,
      ) => {
        if (isMainFrame === false || errorCode === -3) return;
        finish(false);
      };
      const onRendererGone = () => finish(false);
      window.once('closed', onClosed);
      window.once('ready-to-show', onReady);
      window.webContents.once('did-fail-load', onLoadFailure);
      window.webContents.once('render-process-gone', onRendererGone);
    });
  }

  /**
   * A wake that arrived mid-transition focuses the settled window now. It never
   * escalates to `activate`: that recovery deactivates the active Profile, which
   * is exactly the account the transition just opened. When the transition left
   * no focusable window behind, the identity entry is rebuilt directly instead.
   */
  private flushPendingRestore(): void {
    if (!this.pendingRestoreAfterTransition || this.isTransitioning) return;
    this.pendingRestoreAfterTransition = false;
    if (!this.focusActiveWindow()) this.recoverIdentityEntry();
  }

  // ============ Window Access ============

  /**
   * 获取 Profile Access 窗口
   */
  getProfileAccessWindow(): BrowserWindow | null {
    return this.profileAccessWindow;
  }

  /**
   * 获取主窗口
   */
  getMainWindow(): BrowserWindow | null {
    return this.mainWindow;
  }

  /**
   * 获取当前活动窗口
   */
  getActiveWindow(): BrowserWindow | null {
    // The identity gate owns the foreground while it is open; a session window
    // kept for a cancelled "Add account" gate is never revealed underneath it.
    return this.profileAccessWindow || this.mainWindow;
  }

  /** True when the main window already belongs to this active Profile. */
  isMainWindowForProfile(profileId: string): boolean {
    return Boolean(
      this.mainWindow &&
      !this.mainWindow.isDestroyed() &&
      this.activeMainProfileId === profileId &&
      this.runtimeManager?.getActiveProfileId() === profileId,
    );
  }

  /** True when the sender is the live identity window that owns login attempts. */
  isProfileAccessWindow(sender: Electron.WebContents | null | undefined): boolean {
    return Boolean(
      sender &&
      this.profileAccessWindow &&
      !this.profileAccessWindow.isDestroyed() &&
      this.profileAccessWindow.webContents === sender,
    );
  }

  /**
   * True only while the sender's main window is the renderer of the Profile
   * that is still active. A stale workspace from an earlier Profile never owns
   * account-destructive IPC.
   */
  isActiveProfileWindow(sender: Electron.WebContents | null | undefined): boolean {
    return Boolean(
      sender &&
      this.mainWindow &&
      !this.mainWindow.isDestroyed() &&
      this.mainWindow.webContents === sender &&
      this.activeMainProfileId !== null &&
      this.runtimeManager?.getActiveProfileId() === this.activeMainProfileId,
    );
  }

  /**
   * Recover the identity entry after the gate closes or the app is reactivated.
   *
   * A preserved session window is only usable while its renderer still matches
   * the active runtime. Otherwise it is destroyed and a fresh identity gate is
   * created, so tray/keyboard/second-instance recovery always finds a window.
   */
  recoverIdentityEntry(): BrowserWindow | null {
    if (this.isTransitioning) return this.profileAccessWindow;
    if (this.hibernatedMain && !this.hasActiveSessionProfile(this.hibernatedMain.profileId)) {
      this.hibernatedMain = null;
    }
    if (this.mainWindow && !this.hasActiveSession()) this.destroyMainWindow();
    // Recovery is user-initiated (tray/activate/second instance): it ends
    // hidden startup, before a fresh gate captures its show-on-ready intent.
    this.startupHidden = false;
    const window = this.createProfileAccessWindow();
    // Reusing an existing but hidden gate must actually reveal it; a fresh
    // gate is revealed by its own ready-to-show handler.
    if (!window.isDestroyed()) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
    }
    return window;
  }

  focusMainWindow(): boolean {
    if (!this.mainWindow && this.hibernatedMain) {
      if (!this.restoreHibernatedMainWindow()) return false;
      this.cancelTraySleep();
      return true;
    }
    if (!this.canNavigateToMainWindow() || !this.mainWindow) {
      return false;
    }
    this.startupHidden = false;
    this.cancelTraySleep();

    if (this.mainWindow.isMinimized()) {
      this.mainWindow.restore();
    }

    this.mainWindow.show();
    this.mainWindow.focus();
    return true;
  }

  // ============ Private Methods ============

  private hasActiveSessionProfile(profileId: string): boolean {
    return Boolean(profileId && this.runtimeManager?.getActiveProfileId() === profileId);
  }

  /** A live Profile session owns the main window and is still the active runtime. */
  private hasActiveSession(): boolean {
    return Boolean(
      this.mainWindow &&
      !this.mainWindow.isDestroyed() &&
      this.activeMainProfileId !== null &&
      this.runtimeManager?.getActiveProfileId() === this.activeMainProfileId,
    );
  }

  /** Remove a workspace renderer whose runtime is gone; closing alone would hide it. */
  private destroyMainWindow(): void {
    const mainWindow = this.mainWindow;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.destroy();
    this.mainWindowStateManager?.unmanage();
    this.mainWindowStateManager = null;
    this.mainWindow = null;
    this.activeMainProfileId = null;
  }

  /**
   * 加载窗口内容
   */
  private loadWindowContent(window: BrowserWindow, route: string): void {
    if (this.config.isDev) {
      // 开发模式：加载 Vite dev server
      // 注意：HashRouter 使用 #/path 格式
      const hash = route === '/' ? '' : `#${route}`;
      const url = `${this.config.devServerUrl}${hash}`;
      logger.debug('Loading dev URL', { url, route });
      void window.loadURL(url).catch((error) => {
        logger.error('Failed to load dev URL', { route, url, error });
      });
    } else {
      // 生产模式：加载打包的 HTML
      const htmlPath = path.join(__dirname, '../dist-renderer/index.html');
      if (route === '/') {
        void window.loadFile(htmlPath).catch((error) => {
          logger.error('Failed to load renderer HTML file', { route, htmlPath, error });
        });
      } else {
        // 注意：hash 参数会自动添加 #
        void window.loadFile(htmlPath, { hash: route }).catch((error) => {
          logger.error('Failed to load renderer HTML file with route', {
            route,
            htmlPath,
            error,
          });
        });
      }
    }
  }

  /**
   * While a native T3 view is attached to the main window, its occluded shell
   * renderer stops responding to its own timers on macOS. Nudge it once a
   * second so the slot behind the view is re-sampled with a message task.
   */
  private syncT3LayoutWake(window: BrowserWindow): void {
    if (this.stopT3LayoutWake) return;
    this.stopT3LayoutWake = startT3LayoutWake(
      window as unknown as Parameters<typeof startT3LayoutWake>[0],
    );
  }

  private attachWindowDiagnostics(window: BrowserWindow, windowType: WindowType): void {
    window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
      logger.error('Window failed to load content', {
        windowType,
        errorCode,
        errorDescription,
        validatedURL,
      });
    });

    // Shell renderer health is logged with its role and window type so it can
    // be told apart from the native T3 views that share the process tree.
    attachRendererHealthDiagnostics(window.webContents, { role: 'shell', windowType });

    window.webContents.on('console-message', (_event, level, message, line, sourceId) => {
      logger.info('Renderer console message', {
        windowType,
        level,
        message,
        line,
        sourceId,
      });
    });
  }

  private getWindowForSender(webContentsId?: number): BrowserWindow | null {
    if (typeof webContentsId === 'number') {
      const senderWindow = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.id === webContentsId,
      );
      if (senderWindow) {
        return senderWindow;
      }
    }

    return this.getActiveWindow();
  }

  private getWindowControlsState(window: BrowserWindow): WindowControlsState {
    return {
      isMaximized: window.isMaximized() || window.isFullScreen(),
      isMinimizable: window.isMinimizable(),
      isMaximizable: window.isMaximizable() || window.isFullScreenable(),
      isClosable: window.isClosable(),
    };
  }

  private emitWindowControlsState(window: BrowserWindow): WindowControlsState | null {
    if (window.isDestroyed()) {
      return null;
    }

    const state = this.getWindowControlsState(window);
    window.webContents.send(RendererEventChannels.WINDOW_STATE_CHANGED, state);
    return state;
  }

  private attachWindowControlStateSync(window: BrowserWindow): void {
    const emitState = () => {
      this.emitWindowControlsState(window);
    };

    window.on('maximize', emitState);
    window.on('unmaximize', emitState);
    window.on('enter-full-screen', emitState);
    window.on('leave-full-screen', emitState);
    window.on('restore', emitState);
    window.once('ready-to-show', emitState);
    window.webContents.on('did-finish-load', emitState);
  }

  /**
   * 注册 IPC 处理器
   */
  private registerIpcHandlers(): void {
    this.registerProfileAccessHandlers();
    this.registerWindowContextHandlers();
    this.registerWindowControlHandlers();
  }

  private registerProfileAccessHandlers(): void {
    ipcMain.handle(WindowChannels.TRANSITION_TO_PROFILE_ACCESS, async (_event, input: unknown) => {
      const parsed = z
        .union([ProfileIdSchema, z.object({ view: z.literal('login') })])
        .optional()
        .safeParse(input);
      if (!parsed.success)
        return fail({
          code: 'INVALID_REQUEST',
          message: 'Invalid Profile ID',
        });
      const targetProfileId = typeof parsed.data === 'string' ? parsed.data : undefined;
      const view = typeof parsed.data === 'object' ? parsed.data.view : undefined;
      if (targetProfileId && targetProfileId === this.runtimeManager?.getActiveProfileId())
        return ok(null);
      if (this.profileNavigationPending || this.isTransitioning)
        return fail({ code: 'WINDOW_TRANSITION_PENDING', message: 'Profile 切换正在进行' });
      this.profileNavigationPending = true;
      try {
        const target = targetProfileId
          ? (await this.runtimeManager?.listProfiles())?.find(
              (profile) => profile.profileId === targetProfileId,
            )
          : undefined;
        const autoOpen = Boolean(
          targetProfileId && this.runtimeManager && target?.profileKind === 'registered',
        );
        const transitioned = await this.transitionToProfileAccessWindow(
          targetProfileId,
          !autoOpen,
          view,
        );
        // A vetoed deactivation keeps the current workspace and its runtime; the
        // caller must not treat the gate as reached.
        if (!transitioned)
          return fail({
            code: 'PROFILE_DEACTIVATE_BLOCKED',
            message: '无法停用当前 Profile，已保留当前窗口',
          });
        if (autoOpen && targetProfileId && this.runtimeManager) {
          try {
            const prepared = await this.runtimeManager.openProfile(targetProfileId);
            await this.transitionToMainWindow(
              targetProfileId,
              prepared.profileResolver.mainWindowStatePath,
            );
          } catch (error) {
            this.profileAccessWindow?.setEnabled(true);
            logger.warn('Target Profile could not open; Profile Access remains available', {
              error,
            });
          }
        }
        return ok(null);
      } finally {
        this.profileNavigationPending = false;
      }
    });

    // The identity window's registration state is taller than the base
    // skeleton. Only the two known heights are accepted, and the window is not
    // resizable, so this never becomes a user-driven size.
    ipcMain.handle(WindowChannels.SET_PROFILE_ACCESS_HEIGHT, (event, input: unknown) => {
      const parsed = ProfileAccessHeightSchema.safeParse(input);
      if (!parsed.success)
        return fail({ code: 'INVALID_REQUEST', message: 'Invalid window height' });
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window || window.isDestroyed() || window !== this.profileAccessWindow)
        return fail({ code: 'UNAVAILABLE', message: 'Window is not available' });
      const bounds = window.getBounds();
      if (bounds.height !== parsed.data.height) {
        window.setBounds({
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: parsed.data.height,
        });
      }
      return ok(null);
    });
  }

  private registerWindowContextHandlers(): void {
    // 获取当前窗口类型
    ipcMain.handle(WindowChannels.GET_TYPE, (event) => {
      const webContents = event.sender;
      if (this.profileAccessWindow?.webContents === webContents) {
        return ok('profile-access' as const);
      }
      if (this.mainWindow?.webContents === webContents) {
        return ok('main' as const);
      }
      return ok('unknown' as const);
    });

    ipcMain.handle(WindowChannels.FOCUS_MAIN_WINDOW, async () => ok(this.focusMainWindow()));

    ipcMain.handle(WindowChannels.SHELL_SLEEP_READINESS, (event, ready: unknown) => {
      if (typeof ready !== 'boolean')
        return fail({ code: 'INVALID_REQUEST', message: 'Invalid sleep readiness' });
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window || window.isDestroyed() || window !== this.mainWindow) return ok(null);
      this.sleepReadiness.set(window, ready);
      if (ready && !window.isVisible()) this.scheduleTraySleep();
      else if (!ready) this.cancelTraySleep();
      return ok(null);
    });

    ipcMain.handle(WindowChannels.SYNC_CHROME_THEME, (event, theme: DesktopChromeTheme) => {
      if (theme !== 'light' && theme !== 'dark') {
        throw new Error(`Invalid chrome theme: ${String(theme)}`);
      }

      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window || window.isDestroyed()) {
        return fail({ code: 'UNAVAILABLE', message: 'Window is not available' });
      }

      // Only the main workspace uses opaque system chrome. The profile gate and
      // notification windows own their existing transparent surfaces separately.
      if (window === this.mainWindow) applyWindowChromeTheme(window, theme);
      return ok(null);
    });
  }

  private registerWindowControlHandlers(): void {
    ipcMain.handle(WindowChannels.MINIMIZE, (event) => {
      const window = this.getWindowForSender(event.sender.id);
      if (!window || window.isDestroyed() || !window.isMinimizable()) {
        return fail({ code: 'UNAVAILABLE', message: 'Window cannot be minimized' });
      }

      window.minimize();
      return ok(null);
    });

    ipcMain.handle(WindowChannels.TOGGLE_MAXIMIZE, (event) => {
      const window = this.getWindowForSender(event.sender.id);
      if (!window || window.isDestroyed()) {
        return ok(null);
      }

      if (!window.isMaximizable() && !window.isFullScreen()) {
        return ok(this.getWindowControlsState(window));
      }

      if (window.isFullScreen()) {
        window.setFullScreen(false);
      } else if (window.isMaximized()) {
        window.unmaximize();
      } else {
        window.maximize();
      }

      return ok(this.getWindowControlsState(window));
    });

    ipcMain.handle(WindowChannels.CLOSE, (event) => {
      const window = this.getWindowForSender(event.sender.id);
      if (!window || window.isDestroyed() || !window.isClosable()) {
        return fail({ code: 'UNAVAILABLE', message: 'Window cannot be closed' });
      }

      window.close();
      return ok(null);
    });

    ipcMain.handle(WindowChannels.GET_CONTROLS_STATE, (event) => {
      const window = this.getWindowForSender(event.sender.id);
      if (!window || window.isDestroyed()) {
        return ok(null);
      }

      return ok(this.getWindowControlsState(window));
    });
  }

  /**
   * 清理资源
   */
  cleanup(): void {
    logger.info('Cleaning up WindowManager');
    this.cleaningUp = true;
    this.cancelTraySleep();
    this.hibernatedMain = null;
    this.hibernatingProfileId = null;
    this.mainWindowStatePath = null;
    this.disposePerformance?.();
    this.disposePerformance = undefined;
    this.performance = null;
    this.stopT3LayoutWake?.();
    this.stopT3LayoutWake = null;
    clearInterval(this.childrenWatch);
    this.childrenWatch = undefined;

    if (this.profileAccessWindow && !this.profileAccessWindow.isDestroyed()) {
      this.profileAccessWindow.close();
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.close();
    }
    this.profileAccessWindow = null;
    this.mainWindow = null;
    this.profileAccessWindowStateManager = null;
    this.mainWindowStateManager = null;
  }

  private getShellPartition(): string {
    return 'persist:desktop-shell';
  }
}

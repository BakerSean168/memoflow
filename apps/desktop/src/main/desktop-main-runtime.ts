/**
 * DesktopMainRuntime — explicit owner of process-level dependencies.
 *
 * Replaces module-level `let runtimeManager` with a single object that
 * owns all long-lived desktop main-process dependencies:
 *   - WindowManager (window lifecycle)
 *   - DesktopProfileRuntimeManager (profile lifecycle)
 *   - NotificationService (desktop notifications)
 *
 * Created once at module load in main.ts and passed to all consumers.
 *
 * @module desktop-main-runtime
 */

import type { DesktopProfileRuntimeManager } from './profile';
import type { WindowManager } from './lifecycle/window-manager';
import type { NotificationPort, ExternalEditorPort } from './capabilities/ports';
import type { DesktopFeaturesRuntime } from './desktop-features';
import { createLogger } from '@memoflow/utils/logger';
import type { GithubSignInCoordinator } from './profile/github-sign-in-coordinator';
import type { DeviceAuthCoordinator } from './profile/device-auth-coordinator';
import type { DesktopUpdateDiagnosticsService } from './modules/desktop-update/application/desktop-update-diagnostics';
import type { DesktopUpdateCoordinator } from './modules/desktop-update/application/desktop-update-coordinator';
import type { UpdateInstallCoordinator } from './modules/desktop-update/application/update-install-coordinator';
import type { DesktopUpdateInstallReceiptStore } from './modules/desktop-update/application/desktop-update-install-receipt';

export interface DesktopMainRuntimeDisposeOptions {
  /** Keep the updater engine alive until UpdateInstallCoordinator hands off to the installer. */
  readonly preserveDesktopUpdateForHandoff?: boolean;
}

const logger = createLogger('DesktopMainRuntime');

export class DesktopMainRuntime {
  private _notification: NotificationPort | null = null;
  private _desktopFeaturesRuntime: DesktopFeaturesRuntime | null = null;
  private _githubSignInCoordinator: GithubSignInCoordinator | null = null;
  private _deviceAuthCoordinator: DeviceAuthCoordinator | null = null;
  private _desktopUpdateIpcDisposer: (() => void) | null = null;

  constructor(
    readonly windowManager: WindowManager,
    readonly profileRuntimeManager: DesktopProfileRuntimeManager,
    readonly desktopUpdateCoordinator: DesktopUpdateCoordinator,
    readonly desktopUpdateInstallCoordinator: UpdateInstallCoordinator,
    readonly desktopUpdateReceiptStore: DesktopUpdateInstallReceiptStore,
    readonly desktopUpdateDiagnostics: DesktopUpdateDiagnosticsService,
  ) {}

  /** Get the auth context provider for the active profile (or null). */
  get authContextProvider() {
    return this.profileRuntimeManager.getActiveProfileAccessContext();
  }

  /** Active device notification renderer, or null until desktop capabilities are ready. */
  get notification(): NotificationPort | null {
    return this._notification;
  }

  /** Store the notification capability port for lifecycle management. */
  setNotification(port: NotificationPort | null): void {
    this._notification = port;
  }

  setDesktopFeaturesRuntime(runtime: DesktopFeaturesRuntime): void {
    this._desktopFeaturesRuntime = runtime;
  }

  /**
   * The registry-owned external-editor capability port (null before the
   * CapabilityRegistry initializes or when the capability is degraded).
   *
   * Resolved lazily so consumers may be bound before the capability registry
   * exists; a null result degrades gracefully instead of crashing.
   */
  get externalEditor(): ExternalEditorPort | null {
    return this._desktopFeaturesRuntime?.externalEditor ?? null;
  }

  setDeviceAuthCoordinator(coordinator: DeviceAuthCoordinator): void {
    this._deviceAuthCoordinator = coordinator;
  }

  setGithubSignInCoordinator(coordinator: GithubSignInCoordinator): void {
    this._githubSignInCoordinator = coordinator;
  }

  setDesktopUpdateIpcDisposer(dispose: () => void): void {
    this._desktopUpdateIpcDisposer?.();
    this._desktopUpdateIpcDisposer = dispose;
  }

  /**
   * Dispose all owned resources.
   * Called during application shutdown (before-quit).
   *
   * The active Profile is deactivated first: its deactivation hook flushes
   * retryable Routine occurrence persistence and vetoes teardown on failure.
   * Propagating that failure is deliberate — no irreversible desktop capability
   * or updater cleanup may run while a due occurrence is still only in memory.
   *
   * Note: WindowManager cleanup is handled by Electron's window close
   * lifecycle, not here.
   */
  async dispose(options: DesktopMainRuntimeDisposeOptions = {}): Promise<void> {
    logger.info('Disposing DesktopMainRuntime...', {
      preserveDesktopUpdateForHandoff: options.preserveDesktopUpdateForHandoff === true,
    });

    // Durability barrier. On failure this throws before anything below runs,
    // leaving the Profile runtime and its re-armed occurrence intact so a
    // retry can persist it.
    await this.profileRuntimeManager.deactivateProfile({ preserveSelection: true });

    this._deviceAuthCoordinator?.dispose();
    this._githubSignInCoordinator?.dispose();
    this._githubSignInCoordinator = null;
    this._deviceAuthCoordinator = null;

    // Renderer transport is no longer useful once shutdown begins, even when
    // the updater engine itself must survive until installer handoff.
    this._desktopUpdateIpcDisposer?.();
    this._desktopUpdateIpcDisposer = null;

    // Desktop Update is normally disposed with the process runtime. During an
    // update-install shutdown it must survive destructive application cleanup
    // long enough to perform the final installer handoff (DU-1202).
    if (!options.preserveDesktopUpdateForHandoff) {
      this.desktopUpdateInstallCoordinator.destroy();
      this.desktopUpdateCoordinator.destroy();
    }

    if (this._desktopFeaturesRuntime) {
      await this._desktopFeaturesRuntime.destroy();
      this._desktopFeaturesRuntime = null;
    }

    this._notification = null;
    logger.info('DesktopMainRuntime disposed');
  }
}

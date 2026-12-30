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
 *
 * The shell runtime (Phase A) lives in `./lifecycle/shell-runtime` and the
 * per-Profile business-module assembly (Phase B) lives in
 * `./runtime/profile-composition`. This file is the thin entry that owns the
 * process-level singletons, wires both phases together and registers the
 * lifecycle hooks.
 */
import path from 'node:path';
import { getSharedPathResolver } from './runtime-init';
import { registerAppLifecycleHandlers } from './lifecycle';
import { DesktopPerformanceSettings } from './lifecycle/desktop-performance-settings';
import { DesktopShutdownCoordinator } from './lifecycle/desktop-shutdown-coordinator';
import { WindowManager } from './lifecycle/window-manager';
import { createShellRuntimeState, initializeShellRuntime } from './lifecycle/shell-runtime';
import {
  createActiveProfileRuntimeSlot,
  registerBusinessModules,
} from './runtime/profile-composition';
import { configureDesktopShellIdentity } from './utils/app-icon';
import type { DesktopMainRuntime } from './desktop-main-runtime';
import type { PowerSyncDatabase } from '@powersync/node';
import { registerPluginUiSchemePrivileges } from './plugins/plugin-ui-electron';
import { registerT3StableSchemePrivileges } from './ipc/t3-stable-origin';

configureDesktopShellIdentity();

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
const performanceSettings = new DesktopPerformanceSettings(
  path.join(getSharedPathResolver().configDir, 'desktop-performance.json'),
);
const maintenanceChecks = new WeakMap<PowerSyncDatabase, () => boolean>();
const active = createActiveProfileRuntimeSlot();

// ═══════════════════════════════════════════════════════════════════════
// Lifecycle
// ═══════════════════════════════════════════════════════════════════════

// Must run before `app.ready`; the handler itself is bound per Profile partition.
registerPluginUiSchemePrivileges();
// Stable frontend origin for the built-in T3 page (#1984); bound per partition.
registerT3StableSchemePrivileges();

registerAppLifecycleHandlers(
  () =>
    initializeShellRuntime({
      ...createShellRuntimeState({
        getMainRuntime: () => mainRuntime,
        setMainRuntime: (runtime) => {
          mainRuntime = runtime;
        },
        windowManager,
        desktopShutdownCoordinator,
        maintenanceChecks,
        active,
      }),
      registerBusinessModules,
      performanceSettings,
    }),
  () => mainRuntime,
  windowManager,
  desktopShutdownCoordinator,
  performanceSettings,
);

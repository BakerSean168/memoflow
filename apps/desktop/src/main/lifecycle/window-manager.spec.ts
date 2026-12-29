import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app, BrowserWindow, ipcMain } from 'electron';
import { WindowChannels } from '@memoflow/desktop-contracts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TRAY_SLEEP_RETRY_MS, WindowManager } from './window-manager';
import { DesktopLifecyclePreference } from './desktop-lifecycle-preference';
import { DesktopPerformanceSettings } from './desktop-performance-settings';
import type { DesktopFeaturesRuntime } from '../desktop-features';
import type { DesktopProfileRuntimeManager } from '../profile';
import { DesktopShutdownCoordinator } from './desktop-shutdown-coordinator';
import { createBeforeQuitHandler } from './before-quit-handler';

vi.mock('../utils/app-icon', () => ({ resolveWindowIconPath: () => 'test-icon' }));
vi.mock('../utils/resolve-preload-path', () => ({
  resolvePreloadPath: () => 'preload.cjs',
  hasResolvedPreload: () => true,
}));
vi.mock('../runtime-init', () => ({
  getSharedPathResolver: () => ({ profileAccessWindowStatePath: '/unused' }),
}));
vi.mock('../modules/window', () => ({
  WindowStateManager: class {
    width = 1200;
    height = 800;
    manage() {}
    unmanage() {}
    pinHeight() {}
  },
}));

describe('Windows main-window close lifecycle', () => {
  let manager: WindowManager;
  let preference: DesktopLifecyclePreference;
  let root: string;
  let activeProfileId: string | null;
  let deactivateProfile: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    root = mkdtempSync(path.join(tmpdir(), 'mf-close-'));
    preference = new DesktopLifecyclePreference(path.join(root, 'lifecycle.json'));
    activeProfileId = 'profile-a';
    deactivateProfile = vi.fn(async () => {
      activeProfileId = null;
    });
    manager = new WindowManager({ isDev: false });
    manager.configureCloseBehavior(preference, () => false);
    manager.setRuntimeManager({
      getActiveProfileId: () => activeProfileId,
      deactivateProfile,
    } as unknown as DesktopProfileRuntimeManager);
    manager.setDesktopFeaturesRuntime({
      tray: {},
      bindWindow: vi.fn(),
    } as unknown as DesktopFeaturesRuntime);
  });
  afterEach(() => {
    manager.cleanup();
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
  async function open() {
    const transition = manager.transitionToMainWindow('profile-a', path.join(root, 'window.json'));
    manager.getMainWindow()!.emit('ready-to-show');
    await transition;
    return manager.getMainWindow()!;
  }

  it('applies opaque theme backing only to the main window', async () => {
    const main = await open();
    const gate = manager.createProfileAccessWindow();
    const handler = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([channel]) => channel === WindowChannels.SYNC_CHROME_THEME)?.[1];
    expect(handler).toBeDefined();
    await handler!({ sender: main.webContents } as Electron.IpcMainInvokeEvent, 'dark');
    expect(main.setBackgroundColor).toHaveBeenCalledWith('#121216');
    await handler!({ sender: gate.webContents } as Electron.IpcMainInvokeEvent, 'dark');
    expect(gate.setBackgroundColor).not.toHaveBeenCalled();
  });

  it('close hides the same renderer; restore preserves it', async () => {
    const main = await open();
    const send = main.webContents.send;
    main.close();
    expect(main.isDestroyed()).toBe(false);
    expect(main.isVisible()).toBe(false);
    expect(manager.getMainWindow()).toBe(main);
    expect(app.quit).not.toHaveBeenCalled();
    main.minimize();
    expect(manager.focusActiveWindow()).toBe(true);
    expect(main.isVisible()).toBe(true);
    expect(main.isMinimized()).toBe(false);
    expect(main.webContents.send).toBe(send);
  });

  it.each(['disabled', 'unavailable'] as const)(
    '%s tray closes through coordinated app.quit',
    async (mode) => {
      const main = await open();
      if (mode === 'disabled') preference.update('closeToTray', false);
      else manager.setDesktopFeaturesRuntime(null);
      main.close();
      expect(app.quit).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['normal-quit', 'update-install'] as const)(
    'allows terminal close after %s cleanup settles',
    async (reason) => {
      const main = await open();
      const cleanup = vi.fn(async () => {});
      const coordinator = new DesktopShutdownCoordinator({ cleanup });
      manager.configureCloseBehavior(preference, () => coordinator.shouldAllowProcessExit);
      if (reason === 'normal-quit') {
        await createBeforeQuitHandler(coordinator, () => main.close())({
          preventDefault: vi.fn(),
        } as unknown as Electron.Event);
      } else {
        await coordinator.request(reason);
        coordinator.beginTerminalExit(reason);
        main.close();
      }
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(main.isDestroyed()).toBe(true);
    },
  );

  it('routes add account through the existing identity window transition with a login intent', async () => {
    const main = await open();
    const transition = manager.transitionToProfileAccessWindow(undefined, true, 'login');
    await Promise.resolve();
    const gate = manager.getProfileAccessWindow()!;
    gate.emit('ready-to-show');
    await transition;
    expect(main.isDestroyed()).toBe(false);
    expect(main.isVisible()).toBe(false);
    expect(deactivateProfile).not.toHaveBeenCalled();
    expect(gate.loadFile).toHaveBeenCalledWith(expect.any(String), {
      hash: '/profile-access?view=login',
    });
  });

  it('add account keeps the live session and closing the gate returns to it', async () => {
    const main = await open();
    const transition = manager.transitionToProfileAccessWindow(undefined, true, 'login');
    await Promise.resolve();
    const gate = manager.getProfileAccessWindow()!;
    gate.emit('ready-to-show');
    await transition;

    // The session window and its scheduler survive the login gate.
    expect(main.isDestroyed()).toBe(false);
    expect(manager.getMainWindow()).toBe(main);
    // The gate owns the foreground; the session window is never exposed under it.
    expect(manager.focusActiveWindow()).toBe(true);
    expect(gate.isVisible()).toBe(true);
    expect(main.isVisible()).toBe(false);

    gate.close();

    expect(app.quit).not.toHaveBeenCalled();
    expect(manager.getProfileAccessWindow()).toBeNull();
    expect(manager.getMainWindow()).toBe(main);
    expect(main.isVisible()).toBe(true);
  });

  it('rebuilds an actionable identity gate when the preserved session lost its runtime', async () => {
    let sessionProfileId: string | null = 'profile-a';
    manager.setRuntimeManager({
      getActiveProfileId: () => sessionProfileId,
      deactivateProfile: vi.fn(async () => {
        sessionProfileId = null;
      }),
    } as unknown as DesktopProfileRuntimeManager);
    const main = await open();
    const transition = manager.transitionToProfileAccessWindow(undefined, true, 'login');
    await Promise.resolve();
    const gate = manager.getProfileAccessWindow()!;
    gate.emit('ready-to-show');
    await transition;

    // The new account failed to activate after A was already deactivated.
    sessionProfileId = null;
    gate.close();

    expect(main.isDestroyed()).toBe(true);
    expect(manager.getMainWindow()).toBeNull();
    expect(app.quit).not.toHaveBeenCalled();
    const replacement = manager.getProfileAccessWindow();
    expect(replacement).not.toBeNull();
    expect(replacement!.isDestroyed()).toBe(false);
  });

  it('closing an identity gate without a session still quits the app', () => {
    const gate = manager.createProfileAccessWindow();
    gate.close();
    expect(app.quit).toHaveBeenCalledTimes(1);
  });

  it('does not re-enter app.quit when the gate closes during authorized terminal exit', () => {
    manager.configureCloseBehavior(preference, () => true);
    const gate = manager.createProfileAccessWindow();
    gate.close();
    expect(app.quit).not.toHaveBeenCalled();
  });

  it('does not recreate the gate when an add-account gate closes during authorized terminal exit', async () => {
    await open();
    const transition = manager.transitionToProfileAccessWindow(undefined, true, 'login');
    await Promise.resolve();
    const gate = manager.getProfileAccessWindow()!;
    gate.emit('ready-to-show');
    await transition;
    expect(manager.getProfileAccessWindow()).toBe(gate);

    // Shutdown cleanup deactivates the runtime before Electron closes windows.
    activeProfileId = null;
    manager.configureCloseBehavior(preference, () => true);
    gate.close();

    expect(manager.getProfileAccessWindow()).toBeNull();
  });

  it('logging in from an add-account gate never adopts the outgoing renderer', async () => {
    const main = await open();
    const transition = manager.transitionToProfileAccessWindow(undefined, true, 'login');
    await Promise.resolve();
    manager.getProfileAccessWindow()!.emit('ready-to-show');
    await transition;

    activeProfileId = 'profile-b';
    const openNext: Promise<boolean> = manager.transitionToMainWindow(
      'profile-b',
      path.join(root, 'window-b.json'),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(main.isDestroyed()).toBe(true);
    const next = manager.getMainWindow()!;
    next.emit('ready-to-show');
    await openNext;
    expect(manager.getMainWindow()).toBe(next);
    expect(next.isVisible()).toBe(true);
    expect(app.quit).not.toHaveBeenCalled();
  });

  it('retires the outgoing Profile before destroying its window', async () => {
    const main = await open();
    const order: string[] = [];
    deactivateProfile.mockImplementation(async () => {
      order.push('deactivate');
      activeProfileId = null;
    });
    main.once('closed', () => order.push('destroy'));

    const transition = manager.transitionToProfileAccessWindow('local-target');
    await Promise.resolve();
    const gate = manager.getProfileAccessWindow()!;
    gate.emit('ready-to-show');

    await expect(transition).resolves.toBe(true);
    // The old scheduler/runtime is gone before its renderer, so a local account
    // can never be reopened through a stale active runtime.
    expect(order).toEqual(['deactivate', 'destroy']);
    expect(main.isDestroyed()).toBe(true);
    expect(activeProfileId).toBeNull();
  });

  it('keeps the old main window when Profile deactivation is vetoed', async () => {
    const main = await open();
    deactivateProfile.mockRejectedValueOnce(new Error('routine occurrence flush failed'));

    await expect(manager.transitionToProfileAccessWindow()).resolves.toBe(false);

    expect(main.isDestroyed()).toBe(false);
    expect(main.isVisible()).toBe(true);
    expect(manager.getMainWindow()).toBe(main);
    expect(manager.getProfileAccessWindow()).toBeNull();
    expect(manager.canNavigateToMainWindow()).toBe(true);
  });

  it('reports a vetoed deactivation to the renderer instead of opening the gate', async () => {
    const main = await open();
    deactivateProfile.mockRejectedValueOnce(new Error('routine occurrence flush failed'));
    const handler = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([channel]) => channel === WindowChannels.TRANSITION_TO_PROFILE_ACCESS)?.[1];

    await expect(handler!({} as Electron.IpcMainInvokeEvent, undefined)).resolves.toMatchObject({
      ok: false,
      error: { code: 'PROFILE_DEACTIVATE_BLOCKED' },
    });
    expect(main.isDestroyed()).toBe(false);
    expect(manager.getMainWindow()).toBe(main);
  });

  it('never shows a main window whose Profile was deactivated while it loaded', async () => {
    const transition = manager.transitionToMainWindow(
      'profile-a',
      path.join(root, 'window-late.json'),
    );
    const late = manager.getMainWindow()!;
    activeProfileId = 'profile-b';
    late.emit('ready-to-show');

    await expect(transition).resolves.toBe(false);
    expect(late.isVisible()).toBe(false);
    expect(late.isDestroyed()).toBe(true);
    expect(manager.getMainWindow()).toBeNull();
  });

  it('the Profile Access transition destroys the old renderer and restores only the access window', async () => {
    const main = await open();
    main.close();
    const transition = manager.transitionToProfileAccessWindow();
    await Promise.resolve();
    manager.getProfileAccessWindow()!.emit('ready-to-show');
    await transition;
    expect(main.isDestroyed()).toBe(true);
    expect(manager.canNavigateToMainWindow()).toBe(false);
    manager.getProfileAccessWindow()!.hide();
    expect(manager.focusActiveWindow()).toBe(true);
    expect(manager.getProfileAccessWindow()!.isVisible()).toBe(true);
    expect(manager.getMainWindow()).toBeNull();
  });

  it('does not expose an outgoing renderer while the Profile Access window loads', async () => {
    const main = await open();
    const transition = manager.transitionToProfileAccessWindow();
    await Promise.resolve();
    expect(manager.focusActiveWindow()).toBe(false);
    expect(manager.focusMainWindow()).toBe(false);
    expect(main.isDestroyed()).toBe(true);
    manager.getProfileAccessWindow()!.emit('ready-to-show');
    await transition;
  });

  it('folds a tray/shortcut wake during the transition into a post-transition focus', async () => {
    const emit = vi.spyOn(app, 'emit');
    const transition = manager.transitionToMainWindow('profile-a', path.join(root, 'window.json'));

    // The gate is still loading. The wake is consumed instead of escalating to
    // `activate`, which would deactivate the Profile this transition is opening.
    expect(manager.isWindowTransitionPending()).toBe(true);
    expect(manager.restoreActiveWindow()).toBe(true);

    const main = manager.getMainWindow()!;
    main.emit('ready-to-show');
    await expect(transition).resolves.toBe(true);

    expect(main.isVisible()).toBe(true);
    expect(emit).not.toHaveBeenCalledWith('activate');
    expect(manager.isWindowTransitionPending()).toBe(false);
  });

  it.each(['destroyed', 'did-fail-load', 'render-process-gone'] as const)(
    'releases the transition when the incoming renderer never becomes ready (%s)',
    async (mode) => {
      const transition = manager.transitionToMainWindow('profile-a', path.join(root, 'dead.json'));
      const dead = manager.getMainWindow()!;
      if (mode === 'destroyed') dead.destroy();
      else if (mode === 'did-fail-load')
        dead.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', 'file:///index.html', true);
      else dead.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });

      await expect(transition).resolves.toBe(false);
      // A stuck flag would keep tray/shortcut/second-instance recovery out forever.
      expect(manager.isWindowTransitionPending()).toBe(false);

      const next = manager.transitionToMainWindow('profile-a', path.join(root, 'window.json'));
      manager.getMainWindow()!.emit('ready-to-show');
      await expect(next).resolves.toBe(true);
    },
  );

  it('records a wedged shell renderer next to its crashes', async () => {
    // The packaged smoke only saw the shell stop answering its DOM probe
    // (Nightly run 52014267523); the main-process log has to say the renderer
    // itself went unresponsive instead of staying silent.
    const main = await open();
    const output: string[] = [];
    const sink =
      (tag: string) =>
      (...args: unknown[]) =>
        output.push(tag + ' ' + JSON.stringify(args));
    const log = vi.spyOn(console, 'log').mockImplementation(sink('log'));
    const info = vi.spyOn(console, 'info').mockImplementation(sink('info'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(sink('warn'));
    const error = vi.spyOn(console, 'error').mockImplementation(sink('error'));
    main.webContents.emit('unresponsive');
    main.webContents.emit('responsive');
    main.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 133 });
    const text = output.join('\n');
    expect(text).toContain('Renderer process unresponsive');
    expect(text).toContain('Renderer process responsive again');
    expect(text).toContain('Renderer process exited unexpectedly');
    // The shell renderer is distinguished from native T3 views in the log.
    expect(text).toContain('"renderer":"shell"');
    expect(text).toContain('"windowType":"main"');
    expect(text).toContain('"reason":"crashed"');
    expect(text).toContain('"exitCode":133');
    expect(text).not.toContain('"renderer":"t3-view"');
    log.mockRestore();
    info.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  });

  it('releases the gate transition when the identity window fails to load', async () => {
    await open();
    const transition = manager.transitionToProfileAccessWindow();
    await Promise.resolve();
    const gate = manager.getProfileAccessWindow()!;
    gate.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', 'file:///gate.html', true);

    await transition;

    expect(manager.isWindowTransitionPending()).toBe(false);
  });

  it('hidden startup binds the main window without showing it', async () => {
    manager.setStartupHidden(true);
    const main = await open();
    expect(main.isVisible()).toBe(false);
  });

  it('hidden startup auto-enter keeps the main window in tray until explicit restore', async () => {
    manager.setStartupHidden(true);
    const gate = manager.createProfileAccessWindow();
    gate.emit('ready-to-show');
    expect(gate.isVisible()).toBe(false);
    // Capability initialization finishing must not clear hidden intent before
    // auto-enter transitions to the main window (audit zone 5 finding 05).
    const main = await open();
    expect(main.isVisible()).toBe(false);
    expect(manager.focusActiveWindow()).toBe(true);
    expect(main.isVisible()).toBe(true);
  });

  it('a late ready event cannot expose a hidden PIN gate after startup finishes', () => {
    manager.setStartupHidden(true);
    const gate = manager.createProfileAccessWindow();
    manager.setStartupHidden(false);
    gate.emit('ready-to-show');
    expect(gate.isVisible()).toBe(false);
    expect(manager.focusActiveWindow()).toBe(true);
  });

  it('nudges the shell to re-sample layout while a native T3 view covers it', async () => {
    const wake = await import('./t3-layout-wake');
    const spy = vi.spyOn(wake, 'startT3LayoutWake');
    try {
      // The stub window has no content view; provide one so the 500ms child
      // watch sees a native view attached to the main window.
      const main = await open();
      Object.defineProperty(main, 'contentView', { configurable: true, value: { children: [{}] } });
      await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1), { timeout: 2_000 });
      await vi.waitFor(
        () => expect(main.webContents.send).toHaveBeenCalledWith(wake.T3_LAYOUT_WAKE_CHANNEL),
        { timeout: 2_000 },
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('OS session termination requests coordinated quit', async () => {
    const main = await open();
    const event = { preventDefault: vi.fn() };
    main.emit('query-session-end', event);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(app.quit).toHaveBeenCalled();
  });

  function reportSleepReadiness(window: BrowserWindow, ready: boolean) {
    const handler = vi
      .mocked(ipcMain.handle)
      .mock.calls.filter(([channel]) => channel === WindowChannels.SHELL_SLEEP_READINESS)
      .at(-1)?.[1] as
      | ((event: { sender: Electron.WebContents }, value: unknown) => Promise<unknown>)
      | undefined;
    expect(handler).toBeDefined();
    return handler!({ sender: window.webContents }, ready);
  }

  it('keeps a short tray hide fast and cancels the sleep timer on restore', async () => {
    vi.useFakeTimers();
    try {
      manager.configurePerformance(new DesktopPerformanceSettings(path.join(root, 'perf.json')));
      const main = await open();
      await reportSleepReadiness(main, true);
      main.close();
      expect(main.isDestroyed()).toBe(false);
      expect(manager.hasHibernatedMainWindow()).toBe(false);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(manager.restoreActiveWindow()).toBe(true);
      expect(main.isVisible()).toBe(true);
      expect(main.isDestroyed()).toBe(false);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(main.isDestroyed()).toBe(false);
      expect(manager.hasHibernatedMainWindow()).toBe(false);
      expect(deactivateProfile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the idle main window while keeping the unlocked Profile, then restores it', async () => {
    vi.useFakeTimers();
    try {
      manager.configurePerformance(new DesktopPerformanceSettings(path.join(root, 'perf.json')));
      const main = await open();
      await reportSleepReadiness(main, true);
      main.close();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(main.isDestroyed()).toBe(true);
      expect(manager.getMainWindow()).toBeNull();
      expect(manager.hasHibernatedMainWindow()).toBe(true);
      expect(deactivateProfile).not.toHaveBeenCalled();
      expect(app.quit).not.toHaveBeenCalled();

      expect(manager.restoreActiveWindow()).toBe(true);
      const restored = manager.getMainWindow()!;
      expect(restored).not.toBe(main);
      restored.emit('ready-to-show');
      expect(restored.isVisible()).toBe(true);
      expect(restored.loadFile).toHaveBeenCalledWith(expect.any(String));
      expect(manager.hasHibernatedMainWindow()).toBe(false);
      expect(deactivateProfile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the window when the shell is dirty/busy or the T3 guard rejects sleep', async () => {
    vi.useFakeTimers();
    try {
      manager.configurePerformance(new DesktopPerformanceSettings(path.join(root, 'perf.json')));
      const main = await open();
      await reportSleepReadiness(main, false);
      main.close();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(main.isDestroyed()).toBe(false);
      expect(manager.hasHibernatedMainWindow()).toBe(false);

      manager.setSleepGuard(async () => false);
      await reportSleepReadiness(main, true);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(main.isDestroyed()).toBe(false);

      manager.setSleepGuard(async () => true);
      await reportSleepReadiness(main, true);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(main.isDestroyed()).toBe(true);
      expect(manager.hasHibernatedMainWindow()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reschedules tray sleep when the memory policy changes and clears on lock', async () => {
    vi.useFakeTimers();
    try {
      const performance = new DesktopPerformanceSettings(path.join(root, 'perf.json'));
      manager.configurePerformance(performance);
      const main = await open();
      await reportSleepReadiness(main, true);
      main.close();
      performance.update({ memoryPolicy: 'performance' });
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(main.isDestroyed()).toBe(false);

      performance.update({ memoryPolicy: 'memory-saver' });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(main.isDestroyed()).toBe(true);
      expect(manager.hasHibernatedMainWindow()).toBe(true);

      activeProfileId = null;
      expect(manager.restoreActiveWindow()).toBe(false);
      expect(manager.hasHibernatedMainWindow()).toBe(false);
      expect(manager.recoverIdentityEntry()).not.toBeNull();
      expect(deactivateProfile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a transient sleep-guard rejection once per interval without piling up and then releases', async () => {
    vi.useFakeTimers();
    try {
      manager.configurePerformance(new DesktopPerformanceSettings(path.join(root, 'perf.json')));
      const main = await open();
      await reportSleepReadiness(main, true);
      const guard = vi.fn(async () => false);
      manager.setSleepGuard(guard);
      main.close();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(guard).toHaveBeenCalledTimes(1);
      expect(main.isDestroyed()).toBe(false);
      expect(manager.hasHibernatedMainWindow()).toBe(false);

      await vi.advanceTimersByTimeAsync(TRAY_SLEEP_RETRY_MS * 2);
      expect(guard).toHaveBeenCalledTimes(3);

      guard.mockRejectedValueOnce(new Error('probe unavailable'));
      await vi.advanceTimersByTimeAsync(TRAY_SLEEP_RETRY_MS);
      expect(guard).toHaveBeenCalledTimes(4);
      expect(main.isDestroyed()).toBe(false);

      let release!: (value: boolean) => void;
      const pending = new Promise<boolean>((resolve) => {
        release = resolve;
      });
      guard.mockImplementationOnce(() => pending);
      await vi.advanceTimersByTimeAsync(TRAY_SLEEP_RETRY_MS);
      expect(guard).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(TRAY_SLEEP_RETRY_MS);
      expect(guard).toHaveBeenCalledTimes(5);
      release(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(main.isDestroyed()).toBe(true);
      expect(manager.hasHibernatedMainWindow()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels an in-flight sleep check when the window is restored', async () => {
    vi.useFakeTimers();
    try {
      manager.configurePerformance(new DesktopPerformanceSettings(path.join(root, 'perf.json')));
      const main = await open();
      await reportSleepReadiness(main, true);
      let release!: (value: boolean) => void;
      const pending = new Promise<boolean>((resolve) => {
        release = resolve;
      });
      const guard = vi.fn(() => pending);
      manager.setSleepGuard(guard);
      main.close();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(guard).toHaveBeenCalledTimes(1);

      expect(manager.restoreActiveWindow()).toBe(true);
      release(true);
      await vi.advanceTimersByTimeAsync(TRAY_SLEEP_RETRY_MS * 2);
      expect(main.isDestroyed()).toBe(false);
      expect(main.isVisible()).toBe(true);
      expect(manager.hasHibernatedMainWindow()).toBe(false);
      expect(guard).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards an in-flight sleep check when the shell becomes dirty and resumes after it is clean', async () => {
    vi.useFakeTimers();
    try {
      manager.configurePerformance(new DesktopPerformanceSettings(path.join(root, 'perf.json')));
      const main = await open();
      await reportSleepReadiness(main, true);
      let release!: (value: boolean) => void;
      const pending = new Promise<boolean>((resolve) => {
        release = resolve;
      });
      const guard = vi.fn(() => pending);
      manager.setSleepGuard(guard);
      main.close();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(guard).toHaveBeenCalledTimes(1);

      await reportSleepReadiness(main, false);
      release(true);
      await vi.advanceTimersByTimeAsync(TRAY_SLEEP_RETRY_MS * 2);
      expect(main.isDestroyed()).toBe(false);
      expect(guard).toHaveBeenCalledTimes(1);

      guard.mockImplementation(async () => true);
      await reportSleepReadiness(main, true);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(main.isDestroyed()).toBe(true);
      expect(manager.hasHibernatedMainWindow()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels old sleep work when the policy changes during a check or is disabled', async () => {
    vi.useFakeTimers();
    try {
      const performance = new DesktopPerformanceSettings(path.join(root, 'perf.json'));
      manager.configurePerformance(performance);
      const main = await open();
      await reportSleepReadiness(main, true);
      let release!: (value: boolean) => void;
      const pending = new Promise<boolean>((resolve) => {
        release = resolve;
      });
      const guard = vi.fn(() => pending);
      manager.setSleepGuard(guard);
      main.close();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(guard).toHaveBeenCalledTimes(1);

      performance.update({ memoryPolicy: 'performance' });
      release(true);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(main.isDestroyed()).toBe(false);
      expect(manager.hasHibernatedMainWindow()).toBe(false);
      expect(guard).toHaveBeenCalledTimes(1);

      guard.mockImplementation(async () => true);
      performance.update({ memoryPolicy: 'memory-saver' });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(main.isDestroyed()).toBe(true);
      expect(manager.hasHibernatedMainWindow()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards an in-flight sleep check when the active identity locks', async () => {
    vi.useFakeTimers();
    try {
      manager.configurePerformance(new DesktopPerformanceSettings(path.join(root, 'perf.json')));
      const main = await open();
      await reportSleepReadiness(main, true);
      let release!: (value: boolean) => void;
      const pending = new Promise<boolean>((resolve) => {
        release = resolve;
      });
      const guard = vi.fn(() => pending);
      manager.setSleepGuard(guard);
      main.close();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(guard).toHaveBeenCalledTimes(1);

      activeProfileId = null;
      release(true);
      await vi.advanceTimersByTimeAsync(TRAY_SLEEP_RETRY_MS * 2);
      expect(main.isDestroyed()).toBe(false);
      expect(manager.hasHibernatedMainWindow()).toBe(false);
      expect(guard).toHaveBeenCalledTimes(1);
      expect(manager.restoreActiveWindow()).toBe(false);
      expect(manager.recoverIdentityEntry()).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('creates only one main window across repeated restores from tray sleep', async () => {
    vi.useFakeTimers();
    try {
      manager.configurePerformance(new DesktopPerformanceSettings(path.join(root, 'perf.json')));
      const main = await open();
      await reportSleepReadiness(main, true);
      main.close();
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(main.isDestroyed()).toBe(true);
      expect(manager.hasHibernatedMainWindow()).toBe(true);

      expect(manager.restoreActiveWindow()).toBe(true);
      const restored = manager.getMainWindow()!;
      expect(restored).not.toBe(main);
      expect(manager.restoreActiveWindow()).toBe(true);
      expect(manager.focusActiveWindow()).toBe(true);
      expect(manager.focusMainWindow()).toBe(true);
      expect(manager.getMainWindow()).toBe(restored);
      expect(BrowserWindow.getAllWindows()).toEqual([restored]);
      restored.emit('ready-to-show');
      expect(restored.isVisible()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the tray sleep timer on explicit cleanup', async () => {
    vi.useFakeTimers();
    try {
      manager.configurePerformance(new DesktopPerformanceSettings(path.join(root, 'perf.json')));
      const main = await open();
      await reportSleepReadiness(main, true);
      main.close();
      manager.cleanup();
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(manager.hasHibernatedMainWindow()).toBe(false);
      expect(manager.getMainWindow()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

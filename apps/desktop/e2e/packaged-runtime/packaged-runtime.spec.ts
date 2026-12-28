import { registerLocalProfile, unlockLocalProfile } from '../support/profile-access';
import { expectT3NativeSettings, expectT3Surface } from '../support/t3-surface';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import { createIsolatedNativeAgentEnvironment } from './isolated-native-env';

function appendLog(logs: string[], source: string, value: unknown): void {
  logs.push(`[${source}] ${typeof value === 'string' ? value : String(value)}`);
}

async function collectProcessState(app: ElectronApplication): Promise<unknown> {
  try {
    return await app.evaluate(async ({ app, BrowserWindow, WebContentsView }) => {
      const webInfo = (web: Electron.WebContents) => {
        let pid: number | undefined;
        try {
          const value = typeof web.getOSProcessId === 'function' ? web.getOSProcessId() : 0;
          if (value > 0) pid = value;
        } catch {
          /* Renderer already gone. */
        }
        let url: string | undefined;
        try {
          url = web.getURL();
        } catch {
          /* Renderer already gone. */
        }
        return { id: web.id, pid, url, destroyed: web.isDestroyed() };
      };
      const windows = BrowserWindow.getAllWindows().map((win) => ({
        id: win.id,
        visible: win.isVisible(),
        minimized: win.isMinimized(),
        bounds: win.getBounds(),
        webContents: webInfo(win.webContents),
        children: win.contentView.children.map((child) => {
          if (child instanceof WebContentsView) {
            const web = child.webContents;
            let loading = false;
            try {
              loading = web.isLoadingMainFrame();
            } catch {
              /* Renderer already gone. */
            }
            return {
              kind: 'webContentsView',
              visible: child.getVisible(),
              bounds: child.getBounds(),
              loading,
              webContents: webInfo(web),
            };
          }
          return { kind: 'other' };
        }),
      }));
      const metrics = app.getAppMetrics().map((metric) => ({
        pid: metric.pid,
        type: metric.type,
        cpu: metric.cpu,
        memory: metric.memory,
      }));
      return { capturedAt: new Date().toISOString(), windows, metrics };
    });
  } catch (error) {
    return { error: error instanceof Error ? (error.stack ?? error.message) : String(error) };
  }
}

async function checkNativeProviderSettings(app: ElectronApplication, page: Page): Promise<void> {
  const chat = await expectT3Surface(app, page, 'chat');
  await app.evaluate(
    ({ webContents }, id) =>
      webContents
        .fromId(id)!
        .executeJavaScript("history.pushState(null, '', '/settings/providers')", true),
    chat,
  );
  expect(await expectT3NativeSettings(app, page, 'providers')).toBe(chat);
  await expect(page.getByTestId('shell-settings-dialog')).toHaveCount(0);
  await app.evaluate(
    ({ webContents }, id) => webContents.fromId(id)!.executeJavaScript('history.back()', true),
    chat,
  );
  expect(await expectT3Surface(app, page, 'chat')).toBe(chat);
}

function watchElectronApp(app: ElectronApplication, logs: string[]): void {
  app.on('console', (message) => appendLog(logs, `main:${message.type()}`, message.text()));
  const child = app.process();
  child.stdout?.on('data', (chunk) => appendLog(logs, 'stdout', chunk.toString()));
  child.stderr?.on('data', (chunk) => appendLog(logs, 'stderr', chunk.toString()));
  child.on('exit', (code, signal) =>
    appendLog(logs, 'process-exit', `code=${code} signal=${signal}`),
  );
}

function watchShellWindow(page: Page, label: string, logs: string[]): void {
  page.on('console', (message) => appendLog(logs, `${label}:${message.type()}`, message.text()));
  page.on('pageerror', (error) =>
    appendLog(logs, `${label}:pageerror`, error.stack ?? error.message),
  );
  page.on('crash', () => appendLog(logs, `${label}:crash`, 'renderer page crashed'));
}

function readRuntimeLogs(userDataPath: string): string[] {
  const logDir = path.join(userDataPath, 'state', 'logs');
  if (!fs.existsSync(logDir)) return [];
  return fs
    .readdirSync(logDir)
    .filter((name) => name.endsWith('.log'))
    .sort()
    .flatMap((name) => {
      try {
        const content = fs.readFileSync(path.join(logDir, name), 'utf8');
        return [`[file:storage-test-root/state/logs/${name}]\n${content.slice(-32_000)}`];
      } catch (error) {
        return [`[file-error:${name}] ${String(error)}`];
      }
    });
}

const executablePath = process.env.MEMOFLOW_PACKAGED_EXECUTABLE;

const ROUTE_READY_TIMEOUT_MS = 45_000;
const SETTINGS_READY_TIMEOUT_MS = 45_000;
const CLOSE_GRACE_MS = 10_000;

async function closeElectronApp(app: ElectronApplication, logs: string[]): Promise<unknown | null> {
  const child = app.process();
  let closeFailure: unknown = null;
  const closeResult = await Promise.race([
    app
      .close()
      .then(() => 'closed' as const)
      .catch((error: unknown) => {
        closeFailure = error;
        return 'failed' as const;
      }),
    delay(CLOSE_GRACE_MS).then(() => 'timeout' as const),
  ]);

  if (closeResult === 'closed') return null;
  if (closeResult === 'failed') return closeFailure;

  appendLog(
    logs,
    'close-timeout',
    `Electron did not close within ${CLOSE_GRACE_MS}ms; forcing process termination`,
  );
  child.kill('SIGKILL');
  return new Error(`packaged Electron close exceeded ${CLOSE_GRACE_MS}ms`);
}

test('packaged MemoFlow boots through renderer readiness', async ({}, testInfo) => {
  test.setTimeout(180_000);
  expect(
    executablePath,
    'MEMOFLOW_PACKAGED_EXECUTABLE must point to a packaged executable',
  ).toBeTruthy();
  expect(
    fs.existsSync(executablePath!),
    `packaged executable does not exist: ${executablePath}`,
  ).toBe(true);

  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-packaged-smoke-'));
  const userDataPath = path.join(runtimeRoot, 'user-data');
  const logs: string[] = [];
  const rendererPageErrors: string[] = [];
  let electronApp: ElectronApplication | null = null;
  let testFailure: unknown = null;
  let closeFailure: unknown = null;

  try {
    // `--enable-logging=stderr` keeps Chromium's own diagnostics next to the
    // app log in the failure artifact: the macOS providers-surface failure in
    // #1929 left no renderer or main-process trail at all, so the next run has
    // to explain itself instead of only timing out.
    const args = [
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--enable-logging=stderr',
      '--lang=zh-CN',
    ];
    if (process.platform === 'linux') {
      // `electron-builder --dir` produces an unpacked tree owned by the CI user,
      // so chrome-sandbox cannot have the root:root / 4755 permissions it gets
      // after a real package install. Disable Chromium's SUID sandbox only for
      // this headless unpacked-package smoke; installed artifacts keep their
      // normal sandbox behavior.
      args.push('--no-sandbox');
      if (process.env.MEMOFLOW_PACKAGED_USE_GNOME_KEYRING === '1') {
        args.push('--password-store=gnome-libsecret');
      }
    }

    const launchOptions = {
      executablePath,
      args,
      env: {
        ...createIsolatedNativeAgentEnvironment(runtimeRoot),
        MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: userDataPath,
        MEMOFLOW_API_URL: 'http://127.0.0.1:59999/api/v1',
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      },
    };
    electronApp = await electron.launch(launchOptions);
    watchElectronApp(electronApp, logs);

    const mainWindow = await registerLocalProfile(
      electronApp,
      await electronApp.firstWindow({ timeout: 45_000 }),
    );
    watchShellWindow(mainWindow, 'renderer', logs);
    mainWindow.on('pageerror', (error) => rendererPageErrors.push(error.message));

    await expect(mainWindow.getByTestId('app-shell')).toBeVisible({ timeout: 45_000 });

    // Scoped app-vue CSS is a separate library artifact in production builds.
    // Source-based Web fixtures alone cannot catch a missing CSS import here.
    // Windows runners can open at the compact Desktop breakpoint. Select the
    // expected gutter from the viewport, not from the style under test.
    const viewportWidth = await mainWindow.evaluate(() => window.innerWidth);
    expect(viewportWidth).toBeGreaterThanOrEqual(768);
    await expect(mainWindow.locator('.workspace-content-well')).toHaveCSS(
      'margin-top',
      viewportWidth <= 1199 ? '3px' : '4px',
    );
    await expect(mainWindow.locator('.workspace-content-well')).not.toHaveCSS(
      'border-top-left-radius',
      '0px',
    );

    const windowHeader = mainWindow.getByTestId('window-header');
    await expect(windowHeader).toBeVisible();
    const headerAppRegion = await windowHeader.evaluate((element) =>
      getComputedStyle(element).getPropertyValue('-webkit-app-region').trim(),
    );
    expect(headerAppRegion, 'packaged Desktop titlebar must remain a native drag region').toBe(
      'drag',
    );

    const rightPanelToggle = mainWindow.getByTestId('shell-right-panel-toggle');
    await expect(rightPanelToggle).toBeVisible();
    const controlAppRegion = await rightPanelToggle.evaluate((element) =>
      getComputedStyle(element).getPropertyValue('-webkit-app-region').trim(),
    );
    expect(controlAppRegion, 'interactive titlebar controls must opt out of native dragging').toBe(
      'no-drag',
    );

    // Chromium delivers ResizeObserver loop protection through the global error
    // event even though it is not an uncaught application exception. Exercise the
    // packaged listener directly so release gates prove this browser notification
    // cannot replace the live renderer with the fatal startup fallback.
    const resizeObserverNotificationPrevented = await mainWindow.evaluate(() =>
      window.dispatchEvent(
        new ErrorEvent('error', {
          cancelable: true,
          message: 'ResizeObserver loop completed with undelivered notifications.',
        }),
      ),
    );
    expect(
      resizeObserverNotificationPrevented,
      'known ResizeObserver loop notification must be handled with preventDefault',
    ).toBe(false);
    await expect(mainWindow.getByTestId('app-shell')).toBeVisible();
    await expect(mainWindow.getByText('Desktop renderer failed')).toHaveCount(0);

    // Issue #1951: provider and MCP management lives in the built-in T3 Code
    // settings inside the native chat view. Prove that reachable path still
    // mounts the providers workspace and tracks the shell slot bounds on every
    // platform, including macOS where the retired settings-hub entry failed
    // (#1929).
    await checkNativeProviderSettings(electronApp, mainWindow);

    // Shared account settings must only mount password management when the host
    // provides the full CloudAuthClientPort (AUTH_SERVICE_KEY). Desktop exposes
    // a narrower session/device-auth port and must degrade without crashing.
    // Menu navigation is already exercised by desktop-auth-flow.spec.mts. The
    // packaged gate should isolate the production route/component contract so
    // dropdown timing differences cannot hide or mimic an AuthService DI crash.
    await mainWindow.evaluate(() => {
      window.location.hash = '#/settings?tab=account';
    });
    await expect(mainWindow).toHaveURL(/#\/settings\?tab=account$/);
    // The raw hash mutates before Vue Router has resolved the settings deep link.
    // Settings is a shell dialog, not a page: a `/settings` URL opens the dialog
    // over the still-mounted workspace. Gate on that dialog rather than treating
    // the URL mutation itself as navigation completion. Cold packaged runners can
    // spend materially longer loading the first settings chunk than dev/browser
    // builds.
    await expect(mainWindow.getByTestId('shell-settings-dialog')).toBeVisible({
      timeout: ROUTE_READY_TIMEOUT_MS,
    });
    // The named lazy view and the account section mount separately from routing.
    await expect(mainWindow.getByTestId('user-settings-view')).toBeVisible({
      timeout: ROUTE_READY_TIMEOUT_MS,
    });
    await expect(mainWindow.getByTestId('settings-content-scroll')).toBeVisible({
      timeout: SETTINGS_READY_TIMEOUT_MS,
    });
    await expect(mainWindow.getByTestId('account-center-view')).toBeVisible({ timeout: 10_000 });
    expect(
      rendererPageErrors.filter((message) => message.includes('Missing injection: AuthService')),
      'Desktop account/privacy settings must not mount Web-only password auth without the capability',
    ).toEqual([]);

    // Issue #1951: provider and MCP management lives in the built-in T3 Code
    // settings; the outer settings hub no longer offers an AI section, and a
    // stale `?tab=ai` deep link must land on the default section instead of a
    // blank surface.
    await mainWindow.evaluate(() => {
      window.location.hash = '#/settings?tab=ai';
    });
    await expect(mainWindow.getByTestId('user-settings-view')).toBeVisible({
      timeout: ROUTE_READY_TIMEOUT_MS,
    });
    await expect(mainWindow.getByTestId('appearance-theme-row')).toBeVisible();
    await expect(mainWindow.getByTestId('settings-tab-ai')).toHaveCount(0);
    await expect(mainWindow.getByTestId('settings-tab-ai-tools')).toHaveCount(0);
    await mainWindow.evaluate(() => {
      window.location.hash = '#/settings?tab=shortcuts';
    });
    await expect(mainWindow.getByTestId('keyboard-settings')).toBeVisible();
    await expect(mainWindow.getByText('当前使用默认键位', { exact: false })).toHaveCount(0);
    await mainWindow.getByRole('button', { name: '录制：进入目标', exact: true }).click();
    await mainWindow.keyboard.press('Alt+g');
    await mainWindow.getByRole('button', { name: '保存', exact: true }).click();
    await expect(mainWindow.getByTestId('keyboard-settings-status')).toContainText('已保存');
    await mainWindow.getByRole('button', { name: '禁用：进入任务', exact: true }).click();
    await expect(
      mainWindow.getByRole('button', { name: '启用：进入任务', exact: true }),
    ).toBeVisible();
    await testInfo.attach('packaged-keyboard-settings.png', {
      body: await mainWindow.screenshot(),
      contentType: 'image/png',
    });

    // Restart the whole packaged process with the same isolated Profile, rather
    // than accepting an in-memory renderer reload as persistence evidence.
    const restartCloseFailure = await closeElectronApp(electronApp, logs);
    if (restartCloseFailure) throw restartCloseFailure;
    electronApp = null;
    electronApp = await electron.launch(launchOptions);
    watchElectronApp(electronApp, logs);
    const restartedWindow = await unlockLocalProfile(
      electronApp,
      await electronApp.firstWindow({ timeout: 45_000 }),
    );
    watchShellWindow(restartedWindow, 'restarted-renderer', logs);
    await expect(restartedWindow.getByTestId('app-shell')).toBeVisible({ timeout: 45_000 });
    await checkNativeProviderSettings(electronApp, restartedWindow);
    await restartedWindow.evaluate(() => {
      window.location.hash = '#/settings?tab=appearance';
    });
    await expect(restartedWindow.getByTestId('user-settings-view')).toBeVisible({
      timeout: ROUTE_READY_TIMEOUT_MS,
    });
    await expect(restartedWindow.getByTestId('appearance-theme-row')).toBeVisible();
    await restartedWindow.evaluate(() => {
      window.location.hash = '#/settings?tab=shortcuts';
    });
    await expect(restartedWindow.getByTestId('shortcut-module.goal.activate')).toContainText(
      'Alt+G',
    );
    await expect(
      restartedWindow.getByRole('button', { name: '启用：进入任务', exact: true }),
    ).toBeVisible();
    await expect(restartedWindow.getByText('当前使用默认键位', { exact: false })).toHaveCount(0);
    // Leaving settings has one contract and one control since #927: the settings
    // view header owns the only close button at every window width.
    await restartedWindow.getByTestId('settings-close').click();
    await expect(restartedWindow.getByTestId('shell-settings-dialog')).toHaveCount(0);
    await restartedWindow.keyboard.press('Alt+g');
    await expect(restartedWindow).toHaveURL(/#\/goals$/);
    await restartedWindow.keyboard.press('Alt+2');
    await expect(restartedWindow).toHaveURL(/#\/goals$/);
  } catch (error) {
    testFailure = error;
    appendLog(logs, 'smoke-error', error instanceof Error ? (error.stack ?? error.message) : error);
    throw error;
  } finally {
    logs.push(...readRuntimeLogs(userDataPath));
    const processState = testFailure && electronApp ? await collectProcessState(electronApp) : null;
    if (electronApp) {
      closeFailure = await closeElectronApp(electronApp, logs);
      if (closeFailure) {
        appendLog(
          logs,
          'close-error',
          closeFailure instanceof Error
            ? (closeFailure.stack ?? closeFailure.message)
            : closeFailure,
        );
      }
    }
    await testInfo.attach('packaged-runtime.log', {
      body: Buffer.from(`${logs.join('\n')}\n`, 'utf8'),
      contentType: 'text/plain',
    });
    if (testFailure) {
      await testInfo.attach('packaged-runtime-process-state.json', {
        body: Buffer.from(
          JSON.stringify(
            processState ?? { error: 'Electron application was not running at failure time' },
            null,
            2,
          ),
          'utf8',
        ),
        contentType: 'application/json',
      });
    }
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
  }

  if (!testFailure && closeFailure) throw closeFailure;
});

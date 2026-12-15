import { registerLocalProfile, unlockLocalProfile } from '../support/profile-access';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import { _electron as electron, type ElectronApplication } from 'playwright';
import { createIsolatedNativeAgentEnvironment } from './isolated-native-env';

function appendLog(logs: string[], source: string, value: unknown): void {
  logs.push(`[${source}] ${typeof value === 'string' ? value : String(value)}`);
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
    const args = ['--disable-gpu', '--disable-dev-shm-usage', '--lang=zh-CN'];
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
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
      },
    };
    electronApp = await electron.launch(launchOptions);
    electronApp.on('console', (message) =>
      appendLog(logs, `main:${message.type()}`, message.text()),
    );
    electronApp
      .process()
      .stdout?.on('data', (chunk) => appendLog(logs, 'stdout', chunk.toString()));
    electronApp
      .process()
      .stderr?.on('data', (chunk) => appendLog(logs, 'stderr', chunk.toString()));

    const mainWindow = await registerLocalProfile(
      electronApp,
      await electronApp.firstWindow({ timeout: 45_000 }),
    );
    mainWindow.on('console', (message) =>
      appendLog(logs, `renderer:${message.type()}`, message.text()),
    );
    mainWindow.on('pageerror', (error) => {
      rendererPageErrors.push(error.message);
      appendLog(logs, 'renderer:pageerror', error.stack ?? error.message);
    });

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

    // Exercise the packaged host/IPC/database route with no usable native CLI.
    // Saving a connection must not require installation or break builtin setup.
    await mainWindow.evaluate(() => {
      window.location.hash = '#/settings?tab=ai';
    });
    const localSettings = mainWindow.getByTestId('ai-settings-panel');
    await expect(localSettings).toBeVisible({ timeout: SETTINGS_READY_TIMEOUT_MS });
    await expect(mainWindow.getByTestId('ai-provider-add')).toBeVisible();
    for (const driver of ['codex', 'claude', 'pi', 'dsh', 'antigravity']) {
      await mainWindow.getByTestId('ai-provider-add').click();
      const wizard = mainWindow.getByTestId('ai-agent-wizard');
      await wizard.getByTestId(`ai-provider-catalog-${driver}`).click();
      await wizard.getByTestId('ai-instance-continue').click();
      await wizard.getByLabel('显示名称', { exact: true }).fill(`Packaged unavailable ${driver}`);
      await wizard.getByTestId('ai-instance-continue').click();
      await wizard
        .getByLabel('程序路径或命令', { exact: true })
        .fill(
          path.join(
            runtimeRoot,
            'not installed',
            process.platform === 'win32' ? `${driver}.exe` : driver,
          ),
        );
      await expect(wizard.getByLabel('创建和修改目标', { exact: true })).toHaveCount(0);
      await wizard.getByTestId('ai-agent-instance-save').click();
      await expect(wizard).toHaveCount(0);
      const row = localSettings
        .getByTestId('ai-provider-list')
        .getByRole('listitem')
        .filter({ hasText: `Packaged unavailable ${driver}` });
      await expect(row).toBeVisible();
      // Business writes are governed by the central permission policy (#757);
      // per-agent write checkboxes are gone and the native mode defaults to
      // asking before the Agent runs commands or edits files.
      await expect(localSettings.getByLabel('创建和修改目标', { exact: true })).toHaveCount(0);
      await expect(localSettings.getByTestId('ai-agent-native-permission')).toContainText(
        '需要确认',
      );
      // The detail header owns the single check action; a second same-named
      // footer button regressed this gate with a strict-mode violation.
      await expect(
        localSettings.getByRole('button', { name: '检查登录与模型', exact: true }),
      ).toHaveCount(1);
      await localSettings.getByRole('button', { name: '检查登录与模型', exact: true }).click();
      // The detail pane can render several status regions (native connection,
      // AGY sign-in, managed-CLI maintenance). Target the native connection
      // status by testid, and verify the missing-executable result rather
      // than racing an unrelated label or tripping strict mode on a sibling
      // status element.
      const detail = localSettings.getByTestId('ai-provider-detail');
      const nativeStatus = detail.getByTestId('ai-provider-status');
      await expect(nativeStatus).toHaveCount(1);
      await expect(nativeStatus).toContainText(
        driver === 'antigravity' ? 'Antigravity ACP Server' : 'could not be started',
        { timeout: 30_000 },
      );
      // No status region in the detail pane may be blank: an empty
      // role="status" is screen-reader noise (the idle managed-CLI span
      // regressed this gate) and a strict-mode trap for status locators.
      const blankStatuses = await detail
        .locator('[role="status"]')
        .evaluateAll(
          (elements) => elements.filter((element) => !(element.textContent ?? '').trim()).length,
        );
      expect(blankStatuses, 'detail pane must not render empty role="status" elements').toBe(0);
      await expect(mainWindow.getByTestId('ai-provider-add')).toBeEnabled();
    }
    await testInfo.attach('packaged-local-agent-settings.png', {
      body: await mainWindow.screenshot(),
      contentType: 'image/png',
    });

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
    const restartedWindow = await unlockLocalProfile(
      electronApp,
      await electronApp.firstWindow({ timeout: 45_000 }),
    );
    await expect(restartedWindow.getByTestId('app-shell')).toBeVisible({ timeout: 45_000 });
    await restartedWindow.evaluate(() => {
      window.location.hash = '#/settings?tab=ai';
    });
    const restoredLocalSettings = restartedWindow.getByTestId('ai-settings-panel');
    for (const driver of ['codex', 'claude', 'pi', 'dsh', 'antigravity']) {
      const row = restoredLocalSettings
        .getByTestId('ai-provider-list')
        .getByRole('listitem')
        .filter({ hasText: `Packaged unavailable ${driver}` });
      await expect(row).toBeVisible({ timeout: SETTINGS_READY_TIMEOUT_MS });
      await row
        .getByRole('button', { name: `Packaged unavailable ${driver}`, exact: true })
        .click();
      await restoredLocalSettings.getByTestId('ai-agent-delete').click();
      const confirmation = restartedWindow.getByRole('alertdialog', {
        name: '删除该 Provider？',
      });
      await expect(confirmation).toBeVisible();
      await confirmation.getByRole('button', { name: '删除', exact: true }).click();
      // A modal hides background roles; count only after it closes so a hidden
      // provider cannot be mistaken for a successfully deleted provider.
      await expect(confirmation).toBeHidden();
      await expect(row).toHaveCount(0);
    }
    await expect(restartedWindow.getByTestId('ai-provider-add')).toBeEnabled();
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
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
  }

  if (!testFailure && closeFailure) throw closeFailure;
});

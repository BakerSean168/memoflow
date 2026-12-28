import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { _electron as electron, type ElectronApplication } from 'playwright';
import { NotificationChannels, RoutineChannels } from '@memoflow/desktop-contracts';
import type { NotificationClientDTO } from '@memoflow/notification-contracts';
import { enterLocalWorkspace } from './support/profile-access';

interface BridgeWindow {
  electronAPI: { invoke(channel: string, payload?: unknown): Promise<unknown> };
}

async function invoke<T>(page: Page, channel: string, payload?: unknown): Promise<T> {
  const result = (await page.evaluate(
    ({ channel, payload }) =>
      (window as unknown as BridgeWindow).electronAPI.invoke(channel, payload),
    { channel, payload },
  )) as { ok: boolean; data: T; error?: unknown };
  expect(result.ok, JSON.stringify(result.error)).toBe(true);
  return result.data;
}

async function launch(storageRoot: string): Promise<ElectronApplication> {
  // Same isolated acceptance runs against the local build by default and can be
  // pointed at the release artifact through the packaged-runtime entry contract.
  const packagedExecutable = process.env.MEMOFLOW_PACKAGED_EXECUTABLE;
  const args = ['--disable-gpu', '--disable-dev-shm-usage'];
  if (process.platform === 'linux' && process.env.MEMOFLOW_E2E_USE_GNOME_KEYRING === '1') {
    args.push('-r', path.resolve('e2e/support/real-keyring-playwright-loader.cjs'));
  }
  if (packagedExecutable && process.platform === 'linux') {
    // electron-builder --dir output cannot carry the root-owned SUID helper.
    args.push('--no-sandbox');
  } else {
    args.push(path.resolve('dist-electron/main.cjs'));
  }
  const app = await electron.launch({
    args,
    cwd: process.cwd(),
    ...(packagedExecutable ? { executablePath: packagedExecutable } : {}),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      // The isolated local Profile uses IPC even when the API is unavailable.
      MEMOFLOW_API_URL: 'http://127.0.0.1:59999/api/v1',
      MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: storageRoot,
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    },
  });
  app.process().stdout?.on('data', (chunk) => console.log('[desktop]', String(chunk)));
  app.process().stderr?.on('data', (chunk) => console.log('[desktop-stderr]', String(chunk)));
  await app.firstWindow({ timeout: 45_000 });
  if (process.platform === 'linux') {
    const backend = await app.evaluate(async ({ safeStorage }) => ({
      available: await safeStorage.isAsyncEncryptionAvailable(),
      name: safeStorage.getSelectedStorageBackend(),
    }));
    expect(backend.available).toBe(true);
    expect(['basic_text', 'unknown']).not.toContain(backend.name);
  }
  return app;
}

/** Bootstrap a throwaway Profile; reminders run by default after every restart. */
async function isolatedRoutineLauncher(
  storageRoot: string,
): Promise<() => Promise<ElectronApplication>> {
  const initial = await launch(storageRoot);
  try {
    await enterLocalWorkspace(initial);
  } finally {
    await initial.close();
  }
  const registry = JSON.parse(
    fs.readFileSync(path.join(storageRoot, 'data', 'shared', 'profiles', 'registry.json'), 'utf8'),
  ) as { profiles: Array<{ localOwnerId: string }> };
  expect(registry.profiles).toHaveLength(1);
  expect(registry.profiles[0]!.localOwnerId).toBeTruthy();
  return () => launch(storageRoot);
}

async function popup(app: ElectronApplication, title: string, timeout = 45_000): Promise<Page> {
  let visible: Page | undefined;
  await expect
    .poll(
      async () => {
        for (const page of app
          .windows()
          .filter((item) => item.url().includes('/custom-notification'))) {
          // Old windows can be destroyed and replaced during a delivery.
          const card = page.getByTestId('notification-open').filter({ hasText: title });
          if (await card.isVisible().catch(() => false)) {
            visible = page;
            return true;
          }
        }
        return false;
      },
      { timeout, message: `Expected visible Desktop notification: ${title}` },
    )
    .toBe(true);
  return visible!;
}

async function completeFromInbox(main: Page, notificationId: string): Promise<void> {
  const item = main.locator(`[data-notification-id="${notificationId}"]`);
  // The inbox swaps the timestamp for quick actions only on hover or focus.
  // Exercise that interaction before asking Playwright to click the action.
  await item.focus();
  await expect(item).toBeFocused();
  const header = item.locator('..').getByTestId('notification-header-actions');
  await expect(header).toHaveCSS('pointer-events', 'auto');
  await header.getByTestId('notification-action-complete').click();
}

async function attention(page: Page): Promise<number> {
  return (await invoke<{ count: number }>(page, NotificationChannels.GET_ATTENTION_COUNT)).count;
}

async function pending(page: Page): Promise<NotificationClientDTO[]> {
  return (
    await invoke<{ notifications: NotificationClientDTO[] }>(page, NotificationChannels.LIST, {
      needsAttention: true,
      page: 1,
      limit: 20,
    })
  ).notifications;
}

function readRuntimeLogs(storageRoot: string): string {
  const logDir = path.join(storageRoot, 'state', 'logs');
  if (!fs.existsSync(logDir)) return '';
  return fs
    .readdirSync(logDir)
    .filter((name) => name.endsWith('.log'))
    .map((name) => {
      try {
        return fs.readFileSync(path.join(logDir, name), 'utf8');
      } catch {
        return '';
      }
    })
    .join('\n');
}

/**
 * The durable Desktop transport only marks a delivery presented after the real
 * custom-notification renderer reports CUSTOM_PRESENTED. Read that acknowledgement
 * from the isolated profile's runtime log instead of inferring it from the DOM.
 */
async function expectCustomPresented(storageRoot: string, notificationId: string): Promise<void> {
  await expect
    .poll(
      () =>
        readRuntimeLogs(storageRoot)
          .split('\n')
          .filter((line) => line.includes('Delivery completed'))
          .some((line) => line.includes(notificationId) && line.includes('"rendered":true')),
      { timeout: 20_000 },
    )
    .toBe(true);
}

test('ordinary timeout and persistent Routine attention share canonical actions across windows and restart', async ({}, testInfo) => {
  // The durable 60s Elapsed interval adds one full reminder wait per phase.
  test.setTimeout(360_000);
  const storageRoot = testInfo.outputPath('isolated-profile');
  const launchProfile = await isolatedRoutineLauncher(storageRoot);
  let app = await launchProfile();
  try {
    let main = await enterLocalWorkspace(app);
    await main.getByTestId('capsule-nav-notification').click();
    await expect(main.getByTestId('notification-center')).toBeVisible();

    const ordinary = await invoke<NotificationClientDTO>(main, NotificationChannels.CREATE, {
      workflowKey: 'system.general',
      title: 'Ordinary attention acceptance',
      content: 'Auto-dismiss must preserve unread attention.',
      type: 'Info',
      category: 'System',
      sendImmediately: true,
      channels: ['InApp', 'Desktop'],
    });
    let notice = await popup(app, 'Ordinary attention acceptance');
    // This is also the live renderer boundary used by Desktop's local
    // reminder/notification transport; SQLite facts alone are not evidence.
    await expectCustomPresented(storageRoot, ordinary.id);
    // Exercise the real 30 second presentation timer, without replacing any product clock.
    await expect(notice.getByTestId('notification-open')).toHaveCount(0, { timeout: 36_000 });
    expect(
      (await invoke<NotificationClientDTO>(main, NotificationChannels.GET, ordinary.id)).isRead,
    ).toBe(false);
    expect(await attention(main)).toBe(1);
    await invoke(main, NotificationChannels.MARK_READ, ordinary.id);
    await expect.poll(() => attention(main)).toBe(0);

    await invoke(main, RoutineChannels.CREATE, {
      name: 'Attention acceptance break',
      description: 'Persistent elapsed timer and owner completion.',
      trigger: {
        type: 'Elapsed',
        timingOwner: 'scheduler',
        // Desktop durable Elapsed re-presents an unfinished occurrence at its
        // interval, and each presentation restarts the "reminded ago" label.
        // Keep the interval longer than the 31s elapsed observation and the
        // restart window below, so this phase still proves one continuous
        // timer and an acknowledged presentation that stays dismissed.
        durationMs: 60_000,
        anchor: 'last-satisfied',
      },
      profileIds: [],
    });
    notice = await popup(app, 'Attention acceptance break', 75_000);
    await expect(notice.locator('[data-testid="notification-complete"]')).toBeVisible();
    await expect(notice.getByTestId('notification-elapsed')).toContainText(/00:3[1-9]/, {
      timeout: 36_000,
    });
    await expect(notice.getByTestId('notification-read')).toBeVisible();
    expect(await attention(main)).toBe(1);
    const first = (await pending(main))[0]!;
    await expectCustomPresented(storageRoot, first.id);
    await notice.screenshot({ path: testInfo.outputPath('routine-persistent-timer.png') });
    await testInfo.attach('routine-persistent-timer', {
      path: testInfo.outputPath('routine-persistent-timer.png'),
      contentType: 'image/png',
    });
    await notice.getByTestId('notification-read').click();
    await expect(notice.getByTestId('notification-open')).toHaveCount(0);
    expect(
      (await invoke<NotificationClientDTO>(main, NotificationChannels.GET, first.id)).isRead,
    ).toBe(true);
    expect(await attention(main)).toBe(1);
    await expect(main.getByTestId('capsule-badge-notification')).toHaveAttribute(
      'aria-label',
      /, 1 /,
    );
    await expect(main.locator('[data-notification-id="' + first.id + '"]')).toHaveAttribute(
      'data-read-state',
      'read',
    );

    // Acknowledged delivery stays dismissed across a real host restart; owner work remains.
    await app.close();
    app = await launchProfile();
    main = await enterLocalWorkspace(app);
    await main.getByTestId('capsule-nav-notification').click();
    await expect(main.getByTestId('notification-center')).toBeVisible();
    expect(await attention(main)).toBe(1);
    expect((await pending(main)).map((row) => row.id)).toEqual([first.id]);
    await main.waitForTimeout(1_500);
    for (const page of app
      .windows()
      .filter((page) => page.url().includes('/custom-notification'))) {
      await expect(page.getByTestId('notification-open')).toHaveCount(0);
    }
    await main.screenshot({ path: testInfo.outputPath('read-routine-still-pending.png') });

    // The notification center completes the owner, then the existing last-satisfied trigger starts again.
    await completeFromInbox(main, first.id);
    await expect.poll(() => attention(main)).toBe(0);
    notice = await popup(app, 'Attention acceptance break', 75_000);
    const second = (await pending(main))[0]!;
    expect(second.id).not.toBe(first.id);
    expect(await attention(main)).toBe(1);

    // Custom snooze uses the real owner deadline and produces one actionable occurrence on return.
    await notice.getByTestId('notification-snooze').click();
    await notice.getByTestId('notification-snooze-minutes').fill('1');
    await notice.getByTestId('notification-snooze-apply').click();
    await expect(notice.getByTestId('notification-open')).toHaveCount(0);
    await expect.poll(() => attention(main)).toBe(0);
    expect(
      (await invoke<NotificationClientDTO>(main, NotificationChannels.GET, second.id)).isRead,
    ).toBe(true);
    notice = await popup(app, 'Attention acceptance break', 90_000);
    await expect.poll(() => attention(main)).toBe(1);
    await expect(main.getByTestId('notification-item')).toHaveCount(1);
    await expect(main.getByTestId('capsule-badge-notification')).toHaveAttribute(
      'aria-label',
      /, 1 /,
    );
    const resumed = await pending(main);
    expect(resumed).toHaveLength(1);
    await expectCustomPresented(storageRoot, resumed[0]!.id);

    // A main-window action closes the still-visible popup through the shared database event.
    await completeFromInbox(main, resumed[0]!.id);
    await expect.poll(() => attention(main)).toBe(0);
    await expect(notice.getByTestId('notification-open')).toHaveCount(0);
  } finally {
    await app.close().catch(() => {});
  }
});

test('isolated routine-local profile presents, completes, re-arms, drops stale windows and honors disabled preferences', async ({}, testInfo) => {
  test.setTimeout(360_000);
  const storageRoot = testInfo.outputPath('routine-local-isolated-profile');
  const routineName = 'Routine local isolated presentation';

  const launchProfile = await isolatedRoutineLauncher(storageRoot);
  const app = await launchProfile();
  try {
    const main = await enterLocalWorkspace(app);
    await invoke(main, RoutineChannels.CREATE, {
      name: routineName,
      description: 'Isolated durable Elapsed presentation acceptance.',
      trigger: {
        type: 'Elapsed',
        timingOwner: 'scheduler',
        durationMs: 8_000,
        anchor: 'last-satisfied',
      },
      profileIds: [],
    });

    // Offline due -> materialized occurrence -> real custom window -> the renderer
    // acknowledges CUSTOM_PRESENTED back into the durable transport.
    let notice = await popup(app, routineName);
    const first = (await pending(main))[0]!;
    await expectCustomPresented(storageRoot, first.id);

    // Completing the owner record re-arms the same local lane for the next round
    // without any network call.
    await notice.getByTestId('notification-complete').click();
    await expect(notice.getByTestId('notification-open')).toHaveCount(0, { timeout: 20_000 });
    notice = await popup(app, routineName);
    const second = (await pending(main)).find((row) => row.id !== first.id)!;
    expect(second).toBeTruthy();
    await expectCustomPresented(storageRoot, second.id);

    // A notification renderer reconnect (reload/crash boundary) must destroy the
    // stale always-on-top window instead of leaving a ghost card behind.
    await app.evaluate(({ BrowserWindow }) => {
      const toast = BrowserWindow.getAllWindows().find((win) =>
        win.webContents.getURL().includes('/custom-notification'),
      );
      toast?.webContents.reload();
    });
    await expect
      .poll(
        () => app.windows().filter((page) => page.url().includes('/custom-notification')).length,
      )
      .toBe(0);
    expect(notice.isClosed()).toBe(true);

    // Disable the Routine preference first, then complete the re-armed occurrence
    // from the notification center. No further occurrence or popup may appear.
    const configuration = await invoke<{
      preferences: { globalEnabled: boolean; version: number };
    }>(main, RoutineChannels.CONFIGURATION_GET);
    await invoke(main, RoutineChannels.PREFERENCES_UPDATE, {
      globalEnabled: false,
      expectedVersion: configuration.preferences.version,
    });
    const disabled = await invoke<{
      preferences: { globalEnabled: boolean; version: number };
    }>(main, RoutineChannels.CONFIGURATION_GET);
    expect(disabled.preferences.globalEnabled).toBe(false);

    await invoke(main, NotificationChannels.EXECUTE_ACTION, {
      notificationId: second.id,
      actionKey: 'complete',
    });
    await expect.poll(() => pending(main).then((rows) => rows.length)).toBe(0);
    await main.waitForTimeout(40_000);
    expect(
      app.windows().filter((page) => page.url().includes('/custom-notification')),
    ).toHaveLength(0);
    expect(await pending(main)).toHaveLength(0);
  } finally {
    await app.close().catch(() => {});
  }
});

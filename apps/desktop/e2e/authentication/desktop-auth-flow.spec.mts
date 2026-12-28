import {
  enterLocalWorkspace,
  registerLocalProfile,
  unlockLocalProfile,
  selectRememberedProfile,
  switchToProfileGate,
  LOCAL_PASSWORD,
} from '../support/profile-access';
import {
  ProfileImportSyncRequestSchema,
  canonicalProfileImportSyncOperations,
} from '@memoflow/data-portability-contracts';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { _electron as electron } from 'playwright';
import type { ElectronApplication } from 'playwright';
import { GoalChannels } from '@memoflow/desktop-contracts';
import { QueryGoalsResSchema } from '@memoflow/goal-contracts';
import { z } from 'zod';

async function launchDesktop(
  userDataPath: string,
  apiOrigin?: string,
): Promise<ElectronApplication> {
  const mainEntry = path.resolve('dist-electron/main.cjs');
  const args = ['--disable-gpu', '--disable-dev-shm-usage', '--lang=zh-CN'];
  if (process.platform === 'linux' && process.env.MEMOFLOW_E2E_USE_GNOME_KEYRING === '1') {
    args.push('-r', path.resolve('e2e/support/real-keyring-playwright-loader.cjs'));
  }
  args.push(mainEntry);
  const electronApp = await electron.launch({
    args,
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: userDataPath,
      // Local-only cases explicitly run offline; never inherit a developer's API.
      MEMOFLOW_API_URL: `${apiOrigin ?? 'http://127.0.0.1:59999'}/api/v1`,
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    },
  });
  electronApp.on('console', (message) => {
    console.log(`[electron-main:${message.type()}] ${message.text()}`);
  });

  if (process.platform === 'linux') {
    const storage = await electronApp.evaluate(async ({ app, safeStorage }) => ({
      encryptionAvailable: await safeStorage.isAsyncEncryptionAvailable(),
      backend: safeStorage.getSelectedStorageBackend(),
      passwordStore: app.commandLine.getSwitchValue('password-store'),
      hasDbusSession: Boolean(process.env.DBUS_SESSION_BUS_ADDRESS),
      hasKeyringControl: Boolean(process.env.GNOME_KEYRING_CONTROL),
    }));
    if (
      !storage.encryptionAvailable ||
      storage.backend === 'basic_text' ||
      storage.backend === 'unknown'
    ) {
      throw new Error(
        `Electron E2E requires a real Linux Secret Service/keyring; backend=${storage.backend}, available=${storage.encryptionAvailable}, passwordStore=${storage.passwordStore || 'unset'}, dbus=${storage.hasDbusSession}, keyring=${storage.hasKeyringControl}`,
      );
    }
  }

  return electronApp;
}

/**
 * Closing with the profile gate window open can hang Electron quit
 * (Nightly .251 auth acceptance: assertions passed, app.close() never
 * returned). Bound the close and force-kill like the packaged smoke does.
 */
async function closeDesktop(app: ElectronApplication | null): Promise<void> {
  if (!app) return;
  const closed = await Promise.race([
    app
      .close()
      .then(() => true)
      .catch(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 15_000)),
  ]);
  if (!closed) app.process().kill('SIGKILL');
}

interface ProfileRegistryFile {
  activeProfileId: string | null;
  profiles: Array<{
    profileId: string;
    profileKind: 'local' | 'registered';
    localOwnerId: string;
    cloudBinding: { cloudAccountId: string } | null;
    lastActiveAt: number;
  }>;
}

const CLOUD_IDENTITY_ID = 'IdentityId_00000000-0000-4000-8000-0000000000e2';
/** Owner set the Profile import checkpoint requires before it is observed. */
const BUSINESS_OWNERS = [
  'goal',
  'task',
  'label',
  'schedule',
  'routine',
  'repository',
  'ai',
  'notification',
  'relation',
] as const;

async function startCloudAuthFixture(
  handle?: (
    method: string,
    pathname: string,
    body: string,
  ) => { status: number; body: unknown } | null,
  options: { sync?: boolean } = {},
): Promise<{
  origin: string;
  requests: string[];
  setIdentity(id: string): void;
  close(): Promise<void>;
}> {
  const requests: string[] = [];
  let tokenPolls = 0;
  let authenticatedIdentityId = CLOUD_IDENTITY_ID;
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    requests.push(`${request.method ?? 'GET'} ${url.pathname}`);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');

    const send = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };

    // O6 imports wait for one complete download checkpoint before the local
    // plan/apply path may run. Deliver the empty target's owner presence and
    // account revision over the real sync protocol instead of the removed
    // profile-import HTTP endpoints.
    if (options.sync && request.method === 'POST' && url.pathname === '/powersync/sync/stream') {
      const identity = authenticatedIdentityId;
      response.on('error', () => undefined);
      const rows = [
        ...BUSINESS_OWNERS.map((owner) => ({
          type: 'profile_import_owner_presence',
          id: `${identity}:${owner}`,
          row: { identity_id: identity, owner, coverage_version: 1, present: 0 },
        })),
        {
          type: 'profile_import_account_revisions',
          id: identity,
          row: { revision: 1, coverage_version: 1 },
        },
      ];
      const bucket = 'user_data[1]';
      const last = String(rows.length);
      const frame = (value: unknown) => response.write(`${JSON.stringify(value)}\n`);
      response.writeHead(200, { 'content-type': 'application/x-ndjson' });
      frame({
        checkpoint: {
          last_op_id: last,
          buckets: [{ bucket, checksum: 0, count: rows.length, priority: 3 }],
        },
      });
      frame({
        data: {
          bucket,
          after: '0',
          next_after: last,
          has_more: false,
          data: rows.map(({ type, id, row }, index) => ({
            op_id: String(index + 1),
            op: 'PUT',
            object_type: type,
            object_id: id,
            data: JSON.stringify(row),
            checksum: 0,
          })),
        },
      });
      frame({ checkpoint_complete: { last_op_id: last } });
      // Keep the stream open; the SDK ends it when the Profile disconnects.
      return;
    }

    const handled = handle?.(request.method ?? 'GET', url.pathname, body);
    if (handled) {
      send(handled.status, handled.body);
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/auth/desktop-sign-in/github') {
      const callback = new URL(url.searchParams.get('redirect_uri')!);
      callback.searchParams.set('state', url.searchParams.get('state')!);
      callback.searchParams.set('code', 'c'.repeat(43));
      response.writeHead(302, { location: callback.toString() });
      response.end();
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/auth/desktop-sign-in/exchange') {
      send(200, { token: `desktop-e2e-${authenticatedIdentityId}` });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/auth/device/code') {
      send(200, {
        device_code: 'main-process-only-device-secret',
        user_code: 'E2E01234',
        verification_uri_complete: `${origin}/auth/device?user_code=E2E01234`,
        expires_in: 600,
        interval: 1,
      });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/auth/device/token') {
      tokenPolls += 1;
      if (tokenPolls === 1) {
        send(400, { error: 'authorization_pending' });
      } else {
        send(200, {
          access_token: `desktop-e2e-${authenticatedIdentityId}`,
          token_type: 'Bearer',
          expires_in: 604_800,
        });
      }
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/auth/get-session') {
      send(200, {
        user: {
          id:
            request.headers.authorization?.replace('Bearer desktop-e2e-', '') ??
            authenticatedIdentityId,
          email: 'github-e2e@example.com',
          name: 'GitHub E2E User',
          emailVerified: true,
        },
        session: { id: 'github-session-e2e', expiresAt: '2030-01-01T00:00:00.000Z' },
      });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/api/v1/powersync/token') {
      send(200, {
        ok: true,
        data: { token: 'powersync-e2e-token', endpoint: `${origin}/powersync`, expiresIn: 60 },
      });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/v1/powersync/crud') {
      send(200, { ok: true });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/api/auth/sign-out') {
      send(200, { success: true });
      return;
    }
    send(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    requests,
    setIdentity(id: string) {
      authenticatedIdentityId = id;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        // Streaming sync responses stay open until the client disconnects.
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function readRegistry(userDataPath: string): ProfileRegistryFile {
  return JSON.parse(
    fs.readFileSync(path.join(userDataPath, 'data', 'shared', 'profiles', 'registry.json'), 'utf8'),
  ) as ProfileRegistryFile;
}

function appMainWindow(app: ElectronApplication): Page {
  const page = app
    .windows()
    .filter((window) => !window.isClosed() && !window.url().includes('profile-access'))
    .at(-1);
  if (!page) throw new Error('Main window is not available');
  return page;
}

/** O6 import recovery requires a fresh complete download checkpoint. */
async function waitForBusinessSync(page: Page): Promise<void> {
  await expect
    .poll(
      async () =>
        page
          .evaluate(async () => {
            const bridge = (
              window as Window & {
                electronAPI: {
                  invoke(channel: string, input: unknown): Promise<unknown>;
                };
              }
            ).electronAPI;
            const result = (await bridge.invoke('sync-status:get-snapshot', {})) as {
              data?: { business?: { hasSynced?: boolean } };
            } | null;
            return result?.data?.business?.hasSynced === true;
          })
          .catch(() => false),
      { timeout: 60_000 },
    )
    .toBe(true);
}

async function openLoginGate(app: ElectronApplication, page: Page): Promise<Page> {
  if (await page.getByTestId('settings-close').isVisible()) {
    await page.getByTestId('settings-close').click();
  }
  await page.getByTestId('shell-account-card').click();
  await page.getByTestId('shell-switch-account').click();
  const gatePromise = app.waitForEvent('window');
  await page.getByTestId('shell-add-account').click();
  const gate = await gatePromise;
  await expect(gate.getByTestId('desktop-profile-login-state')).toBeVisible();
  return gate;
}

/**
 * #1282 两栏壳层的账号区是 Discord 式个人卡片：触发按钮只剩头像，
 * 名字只在下拉卡片里。统一「开 → 断言 → 关」：Escape 收起卡片并把焦点归还触发器，
 * 让后续对 `shell-account-card` 的点击重新打开菜单，而不是把开着的菜单切掉。
 */
async function expectAccountCardName(page: Page, name: string): Promise<void> {
  await page.getByTestId('shell-account-card').click();
  const panel = page.getByTestId('shell-account-card-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('shell-account-card-name')).toHaveText(name);
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
}

function captureRendererConsole(page: Page): void {
  page.on('console', (message) => {
    console.log(`[electron-renderer:${message.type()}] ${message.text()}`);
  });
}

test('native Goal checkpoint survives an Electron restart and saves once through the real local owner', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-goal-checkpoint-e2e-'));
  let app: ElectronApplication | null = null;
  try {
    const launch = () => launchDesktop(path.join(root, 'user-data'));
    app = await launch();
    let page = await enterLocalWorkspace(app);
    const openDraft = async () => {
      await expect(page.getByTestId('app-shell')).toBeVisible();
      await page.evaluate(() => {
        window.location.hash = '/goals?goalForm=create';
      });
      await expect(page.getByTestId('goal-name-input')).toBeEnabled();
    };
    const goals = async () => {
      const result = await page.evaluate(async (channel) => {
        const bridge = (
          window as Window & {
            electronAPI: {
              invoke(channel: string, input: unknown): Promise<unknown>;
            };
          }
        ).electronAPI;
        return bridge.invoke(channel, {});
      }, GoalChannels.LIST);
      return z.object({ ok: z.literal(true), data: QueryGoalsResSchema }).parse(result).data;
    };
    await openDraft();
    expect((await goals()).pagination.total).toBe(0);
    await page.getByTestId('goal-name-input').fill('Electron checkpoint draft');
    await page
      .getByTestId('goal-description-input')
      .fill('Human edits survive a real process restart');
    await expect(page.getByTestId('goal-draft-checkpoint-status')).toContainText(
      /Draft preserved|草稿已在此设备保留/,
    );
    expect((await goals()).pagination.total).toBe(0);
    await closeDesktop(app);
    app = await launch();
    page = await enterLocalWorkspace(app);
    await openDraft();
    await expect(page.getByTestId('goal-name-input')).toHaveValue('Electron checkpoint draft');
    await expect(page.getByTestId('goal-description-input')).toHaveValue(
      'Human edits survive a real process restart',
    );
    await page.getByTestId('save-goal-button').click();
    await expect(page.getByTestId('goal-panel-form')).toBeHidden();
    const saved = await goals();
    expect(saved.pagination.total).toBe(1);
    expect(saved.data[0]).toMatchObject({ name: 'Electron checkpoint draft' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openDraft();
    await expect(page.getByTestId('goal-name-input')).toHaveValue('');
    expect((await goals()).pagination.total).toBe(1);
  } finally {
    await closeDesktop(app);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('account menu add account opens the identity login surface without removing the local account', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-menu-login-e2e-'));
  const userDataPath = path.join(root, 'user-data');
  let app: ElectronApplication | null = null;
  try {
    app = await launchDesktop(userDataPath);
    const main = await registerLocalProfile(app, await app.firstWindow());
    const profileId = readRegistry(userDataPath).activeProfileId;
    await main.getByTestId('shell-account-card').click();
    await expect(main.getByTestId('shell-open-cloud-connection')).toHaveCount(0);
    await expect(main.getByTestId('shell-logout')).toBeVisible();
    await main.getByTestId('shell-switch-account').click();
    await expect(main.getByTestId('shell-manage-profiles')).toHaveCount(0);
    const gatePromise = app.waitForEvent('window');
    await main.getByTestId('shell-add-account').click();
    const gate = await gatePromise;
    await expect(gate.getByTestId('desktop-profile-login-state')).toBeVisible();
    await expect(gate.getByTestId('desktop-profile-login-email')).toBeVisible();
    await expect(gate.getByTestId('desktop-profile-login-password')).toBeVisible();
    await expect(gate.getByTestId('desktop-profile-github-signin')).toBeVisible();
    await expect(gate.getByTestId('desktop-profile-go-register')).toBeVisible();
    expect(readRegistry(userDataPath).profiles.map((profile) => profile.profileId)).toContain(
      profileId,
    );
  } finally {
    await closeDesktop(app);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local account works offline, keeps its profile across restart and signs out to the chooser', async () => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-desktop-e2e-'));
  const userDataPath = path.join(runtimeRoot, 'user-data');
  let electronApp: ElectronApplication | null = null;

  try {
    electronApp = await launchDesktop(userDataPath);
    const mainWindow = await registerLocalProfile(electronApp, await electronApp.firstWindow());
    captureRendererConsole(mainWindow);
    await expect(mainWindow.getByTestId('app-shell')).toBeVisible();
    await expectAccountCardName(mainWindow, 'Nightly Local');

    const profileDirectories = fs
      .readdirSync(path.join(userDataPath, 'data', 'profiles'), {
        withFileTypes: true,
      })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('p_'));
    expect(profileDirectories).toHaveLength(1);

    // Unremembered local accounts must pass the password gate after restart.
    await electronApp.close();
    electronApp = await launchDesktop(userDataPath);
    let restartedMainWindow = await unlockLocalProfile(
      electronApp,
      await electronApp.firstWindow(),
      undefined,
      true,
    );
    captureRendererConsole(restartedMainWindow);
    await expect(restartedMainWindow.getByTestId('app-shell')).toBeVisible();
    await expectAccountCardName(restartedMainWindow, 'Nightly Local');

    await electronApp.close();
    electronApp = await launchDesktop(userDataPath);
    const rememberedWindow = await selectRememberedProfile(
      electronApp,
      await electronApp.firstWindow(),
    );
    await expect(rememberedWindow.getByTestId('app-shell')).toBeVisible();
    await expectAccountCardName(rememberedWindow, 'Nightly Local');

    restartedMainWindow = rememberedWindow;
    // "退出账号" is the only account exit: it removes the last Profile and lands
    // the user on the chooser's empty state.
    const removedProfileId = readRegistry(userDataPath).activeProfileId;
    expect(removedProfileId).not.toBeNull();
    await restartedMainWindow.getByTestId('shell-account-card').click();
    await expect(restartedMainWindow.getByTestId('shell-open-cloud-connection')).toHaveCount(0);
    await expect(restartedMainWindow.getByTestId('shell-logout')).toBeVisible();

    const profilePickerPromise = electronApp.waitForEvent('window', {
      predicate: async (window) => {
        try {
          await window.getByTestId('desktop-profile-access').waitFor({
            state: 'visible',
            timeout: 45_000,
          });
          return true;
        } catch {
          return false;
        }
      },
      timeout: 60_000,
    });
    await restartedMainWindow.getByTestId('shell-logout').click();
    await expect(restartedMainWindow.getByTestId('global-confirm-dialog')).toContainText(
      '退出并注销本地账户？',
    );
    await restartedMainWindow.getByTestId('global-confirm-confirm').click();

    const profilePicker = await profilePickerPromise;
    captureRendererConsole(profilePicker);
    await expect(profilePicker.getByTestId('desktop-profile-access')).toBeVisible();
    await expect(profilePicker.getByTestId('desktop-profile-create-local')).toBeVisible();
    await expect(profilePicker.locator('[data-testid^="desktop-profile-open-"]')).toHaveCount(0);
    await expect.poll(() => readRegistry(userDataPath).profiles).toHaveLength(0);
    expect(
      fs.existsSync(path.join(userDataPath, 'data', 'profiles', removedProfileId as string)),
    ).toBe(false);
  } finally {
    await electronApp?.close();
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
  }
});

test('browser GitHub sign-in opens an independent cloud Profile and preserves the source local account', async () => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-profiles-e2e-'));
  const userDataPath = path.join(runtimeRoot, 'user-data');
  const cloud = await startCloudAuthFixture();
  let electronApp: ElectronApplication | null = null;
  try {
    electronApp = await launchDesktop(userDataPath, cloud.origin);
    await electronApp.evaluate(({ shell }) => {
      Object.defineProperty(shell, 'openExternal', {
        configurable: true,
        value: async () => undefined,
      });
    });
    const mainWindow = await registerLocalProfile(electronApp, await electronApp.firstWindow());
    const before = readRegistry(userDataPath);
    const source = before.profiles.find((profile) => profile.profileId === before.activeProfileId)!;
    const marker = path.join(
      userDataPath,
      'data',
      'profiles',
      source.profileId,
      'source-marker.txt',
    );
    fs.writeFileSync(marker, 'source remains independent');
    await electronApp.close();
    electronApp = await launchDesktop(userDataPath, cloud.origin);
    await electronApp.evaluate(({ shell }) => {
      Object.defineProperty(shell, 'openExternal', {
        configurable: true,
        value: async (url: string) => {
          void fetch(url).catch(() => undefined);
        },
      });
    });
    const loginGate = await electronApp.firstWindow();
    await expect(loginGate.getByTestId('desktop-profile-access')).toBeVisible();
    await loginGate.getByTestId('desktop-profile-create-local').click();
    await loginGate.getByTestId('desktop-profile-github-signin').click();
    await expect.poll(() => readRegistry(userDataPath).profiles.length).toBe(2);
    const target = readRegistry(userDataPath).profiles.find(
      (profile) => profile.profileKind === 'registered',
    )!;
    expect(target.profileId).not.toBe(source.profileId);
    expect(target.localOwnerId).toBe(CLOUD_IDENTITY_ID);
    await expect.poll(() => readRegistry(userDataPath).activeProfileId).toBe(target.profileId);
    await expect.poll(() => mainWindow.isClosed()).toBe(true);
    expect(
      readRegistry(userDataPath).profiles.find((profile) => profile.profileId === source.profileId),
    ).toMatchObject(source);
    expect(fs.readFileSync(marker, 'utf8')).toBe('source remains independent');
    expect(
      fs.existsSync(
        path.join(
          userDataPath,
          'data',
          'shared',
          'secure',
          'cloud-sessions',
          `${source.profileId}.bin`,
        ),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(
          userDataPath,
          'data',
          'shared',
          'secure',
          'cloud-sessions',
          `${target.profileId}.bin`,
        ),
      ),
    ).toBe(true);
    expect(cloud.requests).not.toContain('PUT /api/v1/accounts/me');
    await expect
      .poll(async () => {
        const visible = await Promise.all(
          electronApp!
            .windows()
            .filter((page) => !page.isClosed())
            .map((page) =>
              page
                .getByTestId('app-shell')
                .isVisible()
                .catch(() => false),
            ),
        );
        return visible.some(Boolean);
      })
      .toBe(true);
    const cloudWindow = appMainWindow(electronApp);
    await expect(cloudWindow.getByTestId('app-shell')).toBeVisible();
    cloud.setIdentity('IdentityId_00000000-0000-4000-8000-0000000000e3');
    await cloudWindow.getByTestId('shell-account-card').click();
    await cloudWindow.getByTestId('shell-switch-account').click();
    const anotherGate = await switchToProfileGate(electronApp, cloudWindow, source.profileId);
    await anotherGate.getByTestId('desktop-profile-back').click();
    await anotherGate.getByTestId('desktop-profile-create-local').click();
    await anotherGate.getByTestId('desktop-profile-github-signin').click();
    await expect.poll(() => readRegistry(userDataPath).profiles.length).toBe(3);
    const another = readRegistry(userDataPath).profiles.find(
      (profile) => profile.profileId !== source.profileId && profile.profileId !== target.profileId,
    )!;
    await expect.poll(() => readRegistry(userDataPath).activeProfileId).toBe(another.profileId);
    expect(
      fs.existsSync(
        path.join(
          userDataPath,
          'data',
          'shared',
          'secure',
          'cloud-sessions',
          `${target.profileId}.bin`,
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          userDataPath,
          'data',
          'shared',
          'secure',
          'cloud-sessions',
          `${another.profileId}.bin`,
        ),
      ),
    ).toBe(true);

    await electronApp.close();
    electronApp = null;
    await cloud.close();
    electronApp = await launchDesktop(userDataPath, cloud.origin);
    const offlineWindow = await selectRememberedProfile(
      electronApp,
      await electronApp.firstWindow(),
      another.profileId,
    );
    await expect(offlineWindow.getByTestId('app-shell')).toBeVisible();
    expect(readRegistry(userDataPath).activeProfileId).toBe(another.profileId);
    expect(fs.readFileSync(marker, 'utf8')).toBe('source remains independent');
  } finally {
    await electronApp?.close();
    await cloud.close().catch(() => undefined);
    fs.rmSync(runtimeRoot, { recursive: true, force: true });
  }
});

test('a second local account keeps independent data and its password selection across restart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-multi-guest-e2e-'));
  const userData = path.join(root, 'user-data');
  let app: ElectronApplication | null = null;
  try {
    app = await launchDesktop(userData);
    const firstWindow = await registerLocalProfile(app, await app.firstWindow());
    await expect(firstWindow.getByTestId('app-shell')).toBeVisible();
    const first = readRegistry(userData).profiles[0]!;
    const firstMarker = path.join(userData, 'data', 'profiles', first.profileId, 'independent.txt');
    fs.writeFileSync(firstMarker, 'first account only');
    const firstGate = await openLoginGate(app, firstWindow);
    const secondWindowPromise = app.waitForEvent('window', {
      predicate: async (window) => {
        try {
          await window.getByTestId('app-shell').waitFor({ state: 'visible', timeout: 45_000 });
          return true;
        } catch {
          return false;
        }
      },
      timeout: 60_000,
    });
    await firstGate.getByTestId('desktop-profile-go-register').click();
    await firstGate.getByTestId('desktop-profile-register-mode-local').click();
    await firstGate.getByTestId('desktop-profile-register-name').fill('Work');
    await firstGate.getByTestId('desktop-profile-register-password').fill(LOCAL_PASSWORD);
    await firstGate.getByTestId('desktop-profile-register-confirm').fill(LOCAL_PASSWORD);
    await firstGate.getByTestId('desktop-profile-register-submit').click();
    await expect.poll(() => readRegistry(userData).profiles.length).toBe(2);
    const second = readRegistry(userData).profiles.find(
      (profile) => profile.profileId !== first.profileId,
    )!;
    expect(second.localOwnerId).not.toBe(first.localOwnerId);
    expect(
      fs.existsSync(path.join(userData, 'data', 'profiles', second.profileId, 'independent.txt')),
    ).toBe(false);
    const secondWindow = await secondWindowPromise;
    await expectAccountCardName(secondWindow, 'Work');
    await secondWindow.getByTestId('shell-account-card').click();
    await secondWindow.getByTestId('shell-switch-account').click();
    const firstAgain = await unlockLocalProfile(
      app,
      await switchToProfileGate(app, secondWindow, first.profileId),
    );
    await expect.poll(() => readRegistry(userData).activeProfileId).toBe(first.profileId);
    await firstAgain.getByTestId('shell-account-card').click();
    await firstAgain.getByTestId('shell-switch-account').click();
    const workAgain = await unlockLocalProfile(
      app,
      await switchToProfileGate(app, firstAgain, second.profileId),
    );
    await expectAccountCardName(workAgain, 'Work');
    await closeDesktop(app);
    app = await launchDesktop(userData);
    const locked = await app.firstWindow();
    await expect(locked.getByTestId('desktop-profile-access')).toBeVisible();
    await locked.getByTestId(`desktop-profile-open-${second.profileId}`).click();
    const password = locked.getByTestId(`desktop-profile-password-${second.profileId}`);
    await password.fill('wrong-password');
    await locked.getByTestId('desktop-profile-enter').click();
    await expect(locked.getByTestId('desktop-profile-password-state')).toBeVisible();
    await expect(locked.getByText('密码不正确或解锁凭据已损坏', { exact: true })).toBeVisible();
    await expect(locked.getByTestId('app-shell')).toHaveCount(0);
    const unlocked = await unlockLocalProfile(app, locked, second.profileId);
    await expectAccountCardName(unlocked, 'Work');
    expect(readRegistry(userData).activeProfileId).toBe(second.profileId);
    const firstAfterRestart = readRegistry(userData).profiles.find(
      (profile) => profile.profileId === first.profileId,
    )!;
    // Opening a Profile is the only thing that writes lastActiveAt
    // (ProfileRegistry.touch via activatePreparedProfile), and this test
    // switches back to the first local account, so its recency value moves
    // by design. Every other field must survive the second local account's session,
    // password and restart untouched.
    const { lastActiveAt: firstSnapshotLastActiveAt, ...firstStableFields } = first;
    const { lastActiveAt: firstLastActiveAtAfterRestart, ...firstStableFieldsAfterRestart } =
      firstAfterRestart;
    expect(firstStableFieldsAfterRestart).toEqual(firstStableFields);
    expect(fs.readFileSync(firstMarker, 'utf8')).toBe('first account only');
    expect(Number.isFinite(firstLastActiveAtAfterRestart)).toBe(true);
    expect(firstLastActiveAtAfterRestart).toBeGreaterThanOrEqual(firstSnapshotLastActiveAt);
  } finally {
    await closeDesktop(app);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local account copy preview persists across restart and waits for local content without repeating the cloud commit', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-copy-e2e-'));
  const userData = path.join(root, 'user-data');
  let commitCount = 0;
  const cloud = await startCloudAuthFixture(
    (method, pathname, body) => {
      if (method !== 'PUT' || pathname !== '/api/v1/powersync/crud') return null;
      const parsed = (() => {
        try {
          return ProfileImportSyncRequestSchema.safeParse(JSON.parse(body));
        } catch {
          return null;
        }
      })();
      // Ordinary business CRUD shares this endpoint; only the staged Profile
      // copy carries `profileImport` and needs an acceptance receipt.
      if (!parsed || !parsed.success) return { status: 200, body: { ok: true } };
      const request = parsed.data;
      const ops = request.transactions[0].ops;
      commitCount += 1;
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            profileImportReceipt: {
              protocolVersion: 1,
              batchId: request.profileImport.batchId,
              expectedRevision: request.profileImport.expectedRevision,
              acceptedRevision: String(BigInt(request.profileImport.expectedRevision) + 1n),
              sourceDigest: request.profileImport.sourceDigest,
              operationsDigest: createHash('sha256')
                .update(canonicalProfileImportSyncOperations(ops))
                .digest('hex'),
              operationCount: ops.length,
            },
          },
        },
      };
    },
    { sync: true },
  );
  let app: ElectronApplication | null = null;
  try {
    app = await launchDesktop(userData, cloud.origin);
    // The system browser is the only path that completes browser sign-in: it
    // must follow the authorization redirect back to the desktop callback.
    await app.evaluate(({ shell }) =>
      Object.defineProperty(shell, 'openExternal', {
        configurable: true,
        value: async (url: string) => {
          void fetch(url).catch(() => undefined);
        },
      }),
    );
    await registerLocalProfile(app, await app.firstWindow());
    // Automatic copy invitations may inspect only sources whose keys the user
    // explicitly remembered. Exercise that permission through the password UI.
    await closeDesktop(app);
    app = await launchDesktop(userData, cloud.origin);
    // The system browser is the only path that completes browser sign-in: it
    // must follow the authorization redirect back to the desktop callback.
    await app.evaluate(({ shell }) =>
      Object.defineProperty(shell, 'openExternal', {
        configurable: true,
        value: async (url: string) => {
          void fetch(url).catch(() => undefined);
        },
      }),
    );
    const guest = await unlockLocalProfile(app, await app.firstWindow(), undefined, true);
    await expect(guest.getByTestId('app-shell')).toBeVisible();
    const source = readRegistry(userData).profiles[0]!;
    const seeded = await guest.evaluate(async () => {
      const bridge = (
        window as Window & {
          electronAPI: {
            invoke(channel: string, input: unknown): Promise<unknown>;
          };
        }
      ).electronAPI;
      return bridge.invoke('data-portability:apply', {
        content: JSON.stringify({
          format: 'memoflow.user-data-export',
          schemaVersion: 3,
          productVersion: 'e2e',
          exportedAt: '2026-10-09',
          capabilities: [
            {
              key: 'labels',
              schemaVersion: 3,
              payload: { labels: [{ ref: 'labels:1', name: 'Copy E2E', color: null }] },
            },
          ],
        }),
      });
    });
    expect(seeded).toMatchObject({ ok: true });
    const gate = await openLoginGate(app, guest);
    const targetWindowPromise = app.waitForEvent('window', {
      predicate: async (window) => {
        try {
          await window.getByTestId('app-shell').waitFor({ state: 'visible', timeout: 45_000 });
          return true;
        } catch {
          return false;
        }
      },
      timeout: 60_000,
    });
    await gate.getByTestId('desktop-profile-github-signin').click();
    await expect(gate.getByTestId('desktop-profile-github-waiting')).toBeVisible();
    await expect.poll(() => readRegistry(userData).profiles.length).toBe(2);
    await expect.poll(() => guest.isClosed()).toBe(true);
    const targetWindow = await targetWindowPromise;
    await waitForBusinessSync(targetWindow);
    const dialog = targetWindow.getByTestId('profile-import-dialog');
    await expect(dialog).toBeVisible({ timeout: 45_000 });
    await dialog.getByRole('button', { name: '预览导入', exact: true }).click();
    await expect(dialog.getByRole('button', { name: '确认复制', exact: true })).toBeVisible();
    await expect(dialog.getByTestId('profile-import-delete-source')).not.toBeChecked();
    await dialog.getByRole('button', { name: '确认复制', exact: true }).click();
    await expect(dialog.getByText('已复制到云端，等待本机核验', { exact: true })).toBeVisible();
    expect(commitCount).toBe(1);
    expect(fs.existsSync(path.join(userData, 'data', 'profiles', source.profileId))).toBe(true);
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await closeDesktop(app);
    app = await launchDesktop(userData, cloud.origin);
    const restarted = await selectRememberedProfile(app, await app.firstWindow());
    await expect(restarted.getByTestId('app-shell')).toBeVisible();
    await expect(restarted.getByTestId('profile-import-dialog')).not.toBeVisible();
    // Recovery re-reads the checkpoint; wait for the restarted sync session.
    await waitForBusinessSync(restarted);
    const recoveryGate = await openLoginGate(app, restarted);
    await recoveryGate.getByTestId('desktop-profile-import-profile').click();
    const recovered = recoveryGate.getByTestId('profile-import-dialog');
    await recovered.locator('summary').click();
    await recovered.getByRole('button', { name: /已复制到云端，等待本机核验/ }).click();
    await recovered.getByRole('button', { name: '恢复并重新核验', exact: true }).click();
    await expect(recovered.getByText('已复制到云端，等待本机核验', { exact: true })).toBeVisible();
    expect(commitCount).toBe(1);
    expect(fs.existsSync(path.join(userData, 'data', 'profiles', source.profileId))).toBe(true);
  } finally {
    await closeDesktop(app);
    await cloud.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

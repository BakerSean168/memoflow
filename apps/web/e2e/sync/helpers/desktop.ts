import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page } from '@playwright/test';
import { _electron as electron, type ConsoleMessage, type ElectronApplication } from 'playwright';
// The identity window is the only way into a workspace (#785/#788). This local
// helper mirrors the desktop suite's gate traversal; see profile-access.ts.
import { registerLocalProfile, selectRememberedProfile } from './profile-access';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
const desktopMainEntrypoint = path.join(
  workspaceRoot,
  'apps',
  'desktop',
  'dist-electron',
  'main.cjs',
);
interface ProfileRegistrySnapshot {
  activeProfileId: string | null;
  profiles: Array<{
    profileId: string;
    profileKind: 'local' | 'registered';
    cloudBinding: { cloudAccountId: string } | null;
  }>;
}

export class DesktopAppController {
  private electronApp: ElectronApplication | null = null;
  private currentWindow: Page | null = null;

  constructor(
    private readonly userDataDir: string,
    private readonly apiBaseUrl: string,
  ) {}

  get page(): Page {
    if (!this.currentWindow) {
      throw new Error('Desktop window is not ready.');
    }

    return this.currentWindow;
  }

  /**
   * Launches the desktop and enters a workspace through the identity window.
   *
   * A fresh user-data directory has no Profile, so the first launch registers
   * the local account; later launches (restart) select the Profile the previous
   * run activated. The identity window never exposes the workspace by itself.
   */
  async launch(profileId?: string): Promise<Page> {
    if (!fs.existsSync(desktopMainEntrypoint)) {
      throw new Error(
        `Desktop entrypoint not found at ${desktopMainEntrypoint}. The sync global setup must build desktop first.`,
      );
    }

    // Each run gets an isolated user-data directory so sync assertions are not
    // polluted by a developer's local desktop session.
    fs.mkdirSync(this.userDataDir, { recursive: true });

    // Playwright's Electron launcher installs --password-store=basic, which the
    // keyring check below rejects on Linux. The desktop authentication lane
    // strips those test-only switches through this loader; the collector asks
    // for it the same way it asks for the real Secret Service.
    const launchArgs = ['--disable-gpu', '--disable-dev-shm-usage', desktopMainEntrypoint];
    if (process.platform === 'linux' && process.env.MEMOFLOW_E2E_USE_GNOME_KEYRING === '1') {
      launchArgs.unshift(
        '-r',
        path.join(
          workspaceRoot,
          'apps',
          'desktop',
          'e2e',
          'support',
          'real-keyring-playwright-loader.cjs',
        ),
      );
    }

    this.electronApp = await electron.launch({
      args: launchArgs,
      cwd: path.join(workspaceRoot, 'apps', 'desktop'),
      env: {
        ...process.env,
        MEMOFLOW_API_URL: this.apiBaseUrl,
        MEMOFLOW_DESKTOP_STORAGE_TEST_ROOT: this.userDataDir,
        ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
        NODE_ENV: 'test',
        MEMOFLOW_SYNC_STARTUP_DIAGNOSTICS: '1',
      },
    });

    // Limit diagnostics to startup, before entering any account credentials.
    const startupErrors: string[] = [];
    const onConsole = (message: ConsoleMessage) => {
      if (message.type() === 'error' && startupErrors.length < 5) {
        startupErrors.push(message.text().slice(0, 500));
      }
    };
    this.electronApp.on('console', onConsole);
    try {
      if (process.platform === 'linux') {
        const storage = await this.electronApp.evaluate(({ safeStorage }) => ({
          encryptionAvailable: safeStorage.isEncryptionAvailable(),
          backend: safeStorage.getSelectedStorageBackend(),
        }));
        if (
          !storage.encryptionAvailable ||
          storage.backend === 'basic_text' ||
          storage.backend === 'unknown'
        ) {
          throw new Error(
            `Electron sync E2E requires a real Linux Secret Service/keyring; backend=${storage.backend}, available=${storage.encryptionAvailable}`,
          );
        }
      }

      this.currentWindow = await this.electronApp.firstWindow({ timeout: 45_000 });
    } catch (error) {
      console.error('[sync] Desktop startup failed', {
        exitCode: this.electronApp.process().exitCode,
        windows: this.electronApp.windows().length,
        startupErrors,
        main: await this.electronApp
          .evaluate(({ app, BrowserWindow }) => ({
            ready: app.isReady(),
            appPath: app.getAppPath(),
            nativeWindows: BrowserWindow.getAllWindows().length,
            storageConfigured: Boolean(process.env.LOG_DIR),
            failure: Reflect.get(globalThis, '__memoflowStartupFailure'),
          }))
          .catch(() => null),
      });
      throw error;
    } finally {
      this.electronApp.off('console', onConsole);
    }
    await this.currentWindow.waitForLoadState('domcontentloaded');
    this.currentWindow = await this.enterWorkspace(this.currentWindow, profileId);
    return this.currentWindow;
  }

  /**
   * Traverses the identity window using the desktop suite's shared helpers.
   *
   * Registration happens once per isolated user-data directory. A restart
   * targets the Profile that was active before closing, because the tile list
   * also contains the bootstrap local account and selecting it would leave the
   * cloud-bound sync Profile unopened.
   */
  private async enterWorkspace(first: Page, profileId?: string): Promise<Page> {
    const app = this.electronApp;
    if (!app) {
      throw new Error('Electron app has not been launched.');
    }

    const workspace = first.getByTestId('app-shell');
    const access = first.getByTestId('desktop-profile-access');
    await expect(workspace.or(access)).toBeVisible({ timeout: 45_000 });
    if (await workspace.isVisible()) {
      return first;
    }

    return profileId
      ? selectRememberedProfile(app, first, profileId)
      : registerLocalProfile(app, first);
  }

  /**
   * Connects the desktop to the E2E cloud account through the identity
   * window's email/password sign-in.
   *
   * The GitHub entry now runs the browser authorization (#1121), which needs a
   * real GitHub consent the headless lane cannot perform. Both entries end in
   * the same registered, cloud-bound Profile, so the lane uses the credential
   * path with the account it already prepared for the Web session.
   *
   * The desktop enters a local Profile after passing the identity window, and
   * local Profiles never attach a PowerSync connector, so the lane has to
   * create a registered Profile the same way a user does.
   */
  async connectCloudProfile(credentials: { email: string; password: string }): Promise<Page> {
    const app = this.electronApp;
    if (!app) {
      throw new Error('Electron app has not been launched.');
    }

    const guestWindow = await this.waitForMainWindow();
    // #855 removed the legacy Manage accounts dialog. Adding an account is the
    // identity gate's login state, reached from the sidebar account card's
    // switch-account submenu (#856).
    if (await guestWindow.getByTestId('settings-close').isVisible()) {
      await guestWindow.getByTestId('settings-close').click();
    }
    await guestWindow.getByTestId('shell-account-card').click();
    await guestWindow.getByTestId('shell-switch-account').click();
    const gatePromise = app.waitForEvent('window');
    await guestWindow.getByTestId('shell-add-account').click();
    const gate = await gatePromise;
    await expect(gate.getByTestId('desktop-profile-login-state')).toBeVisible();

    await gate.getByTestId('desktop-profile-login-email').fill(credentials.email);
    await gate.getByTestId('desktop-profile-login-password').fill(credentials.password);

    // Signing in creates a separate registered Profile, so the Shell swaps the
    // guest window for a fresh one bound to the cloud account.
    const cloudWindowPromise = app.waitForEvent('window', {
      predicate: async (page) => {
        try {
          await page.getByTestId('app-shell').waitFor({ state: 'visible', timeout: 45_000 });
          return true;
        } catch {
          return false;
        }
      },
      timeout: 60_000,
    });
    await gate.getByTestId('desktop-profile-login-submit').click();
    const cloudWindow = await cloudWindowPromise;
    await cloudWindow.waitForLoadState('domcontentloaded');
    this.currentWindow = cloudWindow;

    await expect
      .poll(() => this.activeProfileIsCloudBound(), {
        timeout: 30_000,
        message: 'Desktop never activated a cloud-bound Profile after sign-in.',
      })
      .toBe(true);

    return cloudWindow;
  }

  /** Relaunches the desktop and waits for the restored cloud-bound Profile. */
  async restart(): Promise<Page> {
    // Resolve the active Profile before closing: the identity window lists every
    // account, and only this one carries the cloud binding the spec asserts.
    const activeProfileId = this.readProfileRegistry()?.activeProfileId ?? undefined;
    await this.close();
    await this.launch(activeProfileId);

    const mainWindow = await this.waitForMainWindow();
    this.currentWindow = mainWindow;

    await expect
      .poll(() => this.activeProfileIsCloudBound(), {
        timeout: 30_000,
        message: 'Desktop did not restore a cloud-bound Profile after restart.',
      })
      .toBe(true);

    return mainWindow;
  }

  async setWindowSize(width: number, height: number): Promise<{ width: number; height: number }> {
    if (!this.electronApp) {
      throw new Error('Electron app has not been launched.');
    }

    return this.electronApp.evaluate(
      ({ BrowserWindow }, size) => {
        const window = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
        if (!window) throw new Error('Desktop main window is unavailable.');
        window.setBounds({ width: size.width, height: size.height });
        const bounds = window.getBounds();
        return { width: bounds.width, height: bounds.height };
      },
      { width, height },
    );
  }

  async setZoomFactor(factor: number): Promise<void> {
    if (!this.electronApp) {
      throw new Error('Electron app has not been launched.');
    }

    await this.electronApp.evaluate(({ BrowserWindow }, zoomFactor) => {
      const window = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
      if (!window) throw new Error('Desktop main window is unavailable.');
      window.webContents.setZoomFactor(zoomFactor);
    }, factor);
  }

  async close(): Promise<void> {
    if (!this.electronApp) {
      return;
    }

    const app = this.electronApp;
    // A failed startup can leave Electron waiting indefinitely for quit. Only
    // bound that path so a normal restart still requires a clean shutdown.
    const watchdog = !this.currentWindow
      ? setTimeout(() => app.process().kill('SIGKILL'), 15_000)
      : undefined;
    try {
      await app.close();
    } finally {
      clearTimeout(watchdog);
      this.electronApp = null;
      this.currentWindow = null;
    }
  }

  private activeProfileIsCloudBound(): boolean {
    const registry = this.readProfileRegistry();
    if (!registry) {
      return false;
    }

    const active = registry.profiles.find(
      (profile) => profile.profileId === registry.activeProfileId,
    );
    return Boolean(active?.cloudBinding);
  }

  private readProfileRegistry(): ProfileRegistrySnapshot | null {
    const registryPath = path.join(this.userDataDir, 'data', 'shared', 'profiles', 'registry.json');
    if (!fs.existsSync(registryPath)) {
      return null;
    }

    try {
      return JSON.parse(fs.readFileSync(registryPath, 'utf8')) as ProfileRegistrySnapshot;
    } catch {
      return null;
    }
  }

  private async waitForMainWindow(): Promise<Page> {
    await expect
      .poll(
        async () => {
          const mainWindow = await this.findMainWindow();
          return mainWindow ? 'ready' : 'waiting';
        },
        { timeout: 30_000, message: 'Timed out waiting for the desktop main window.' },
      )
      .toBe('ready');

    const mainWindow = await this.findMainWindow();
    if (!mainWindow) {
      throw new Error('Desktop main window never became available.');
    }

    await mainWindow.waitForLoadState('domcontentloaded');
    return mainWindow;
  }

  private async findMainWindow(): Promise<Page | null> {
    if (!this.electronApp) {
      return null;
    }

    for (const page of this.electronApp.windows()) {
      if (page.isClosed()) {
        continue;
      }
      if (await this.isWorkspaceWindow(page)) {
        return page;
      }
    }

    return null;
  }

  /** The Shell's Profile Access window is a picker, not a workspace. */
  private async isWorkspaceWindow(page: Page): Promise<boolean> {
    return page
      .getByTestId('app-shell')
      .isVisible()
      .catch(() => false);
  }
}

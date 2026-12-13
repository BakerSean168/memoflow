import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DesktopUpdateEngine,
  DesktopUpdateEngineCheckResult,
  DesktopUpdateEngineEvent,
  DesktopUpdateEngineInitOptions,
} from '../application/desktop-update-engine';
import {
  collectDesktopInstallationEvidence,
  composeDesktopUpdateShellRuntime,
} from './desktop-update-shell';

class FakeEngine implements DesktopUpdateEngine {
  readonly initialize = vi.fn(async (_options: DesktopUpdateEngineInitOptions) => undefined);
  readonly check = vi.fn<() => Promise<DesktopUpdateEngineCheckResult>>(async () => ({
    kind: 'up-to-date',
  }));
  readonly download = vi.fn(async () => undefined);
  readonly prepare = vi.fn(async () => undefined);
  readonly quitAndInstall = vi.fn();
  readonly destroy = vi.fn();

  subscribe(_listener: (event: DesktopUpdateEngineEvent) => void): () => void {
    return () => undefined;
  }
}

const temporaryDirectories: string[] = [];

function resourcesWithMarker(marker?: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'memoflow-package-type-'));
  temporaryDirectories.push(directory);
  const resourcesPath = join(directory, 'resources');
  mkdirSync(resourcesPath);
  if (marker !== undefined) writeFileSync(join(resourcesPath, 'package-type'), marker);
  return resourcesPath;
}

function execPathWithUninstaller(): string {
  const directory = mkdtempSync(join(tmpdir(), 'memoflow-nsis-'));
  temporaryDirectories.push(directory);
  writeFileSync(join(directory, 'Uninstall MemoFlow.exe'), '');
  return join(directory, 'MemoFlow.exe');
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true });
});

describe('Desktop Update shell composition', () => {
  it('isolates a packaged Nightly from stable update discovery and honors an explicit override', async () => {
    for (const override of [undefined, 'stable'] as const) {
      const engine = new FakeEngine();
      const runtime = composeDesktopUpdateShellRuntime(
        {
          currentVersion: '1.2.3-nightly.20261026.17',
          isPackaged: true,
          platform: 'win32',
          execPath: execPathWithUninstaller(),
          env: {},
        },
        { engine, policy: { mode: 'manual' }, ...(override ? { channel: override } : {}) },
      );
      await runtime.coordinator.initialize();
      expect(engine.initialize).toHaveBeenCalledWith({
        channel: override ?? 'nightly',
        feed: {
          provider: 'github',
          owner: 'BakerSean168',
          repo: 'memoflow',
          channel: override ? 'latest' : 'nightly',
          tagNamePrefix: 'v',
        },
      });
    }
  });

  it('keeps development builds fail-closed without initializing electron-updater', async () => {
    const engine = new FakeEngine();
    const runtime = composeDesktopUpdateShellRuntime(
      {
        currentVersion: '0.14.1',
        isPackaged: false,
        platform: 'win32',
        env: {},
      },
      { engine, policy: { mode: 'manual' } },
    );

    const snapshot = await runtime.coordinator.initialize();

    expect(runtime.installation).toMatchObject({
      owner: 'unsupported',
      reason: 'development-build',
    });
    expect(snapshot.state).toEqual({
      type: 'disabled',
      reason: 'development-build',
    });
    expect(engine.initialize).not.toHaveBeenCalled();
  });

  it('grants self-update authority to the packaged Windows NSIS lane', async () => {
    const engine = new FakeEngine();
    const runtime = composeDesktopUpdateShellRuntime(
      {
        currentVersion: '0.14.1',
        isPackaged: true,
        platform: 'win32',
        execPath: execPathWithUninstaller(),
        env: {},
      },
      { engine, policy: { mode: 'manual' } },
    );

    await runtime.coordinator.initialize();

    expect(runtime.installation).toMatchObject({
      owner: 'memoflow-direct',
      reason: 'direct-nsis',
      capabilities: {
        canCheck: true,
        canDownload: true,
        canSelfInstall: true,
      },
    });
    expect(engine.initialize).toHaveBeenCalledTimes(1);
    expect(engine.initialize).toHaveBeenCalledWith({
      channel: 'stable',
      feed: {
        provider: 'github',
        owner: 'BakerSean168',
        repo: 'memoflow',
        channel: 'latest',
        tagNamePrefix: 'v',
      },
    });
  });

  it('accepts a CI-only feed override without changing installation ownership', async () => {
    const engine = new FakeEngine();
    const runtime = composeDesktopUpdateShellRuntime(
      {
        currentVersion: '1.2.2',
        isPackaged: true,
        platform: 'win32',
        execPath: execPathWithUninstaller(),
        env: {},
      },
      {
        engine,
        feedOverride: {
          provider: 'generic',
          url: 'http://127.0.0.1:4567',
          channel: 'latest',
        },
        policy: { mode: 'manual' },
      },
    );

    await runtime.coordinator.initialize();

    expect(runtime.installation.owner).toBe('memoflow-direct');
    expect(engine.initialize).toHaveBeenCalledWith({
      channel: 'stable',
      feed: {
        provider: 'generic',
        url: 'http://127.0.0.1:4567',
        channel: 'latest',
      },
    });
  });

  it('recognizes Windows Store and portable ownership before direct NSIS', () => {
    expect(
      collectDesktopInstallationEvidence({
        currentVersion: '0.14.1',
        isPackaged: true,
        platform: 'win32',
        isWindowsStore: true,
        env: {},
      }),
    ).toMatchObject({
      isWindowsStore: true,
      portableExecutable: false,
    });

    const portable = composeDesktopUpdateShellRuntime(
      {
        currentVersion: '0.14.1',
        isPackaged: true,
        platform: 'win32',
        env: {
          PORTABLE_EXECUTABLE_FILE: 'C:\\MemoFlow.exe',
        },
      },
      { engine: new FakeEngine(), policy: { mode: 'manual' } },
    );

    expect(portable.installation.owner).toBe('portable');
  });

  it('treats a Windows ZIP extraction as check-only portable, never NSIS', () => {
    const archive = composeDesktopUpdateShellRuntime(
      {
        currentVersion: '0.14.1',
        isPackaged: true,
        platform: 'win32',
        execPath: join(tmpdir(), 'memoflow-zip', 'MemoFlow.exe'),
        env: {},
      },
      { engine: new FakeEngine(), policy: { mode: 'manual' } },
    );

    expect(archive.installation).toMatchObject({
      owner: 'portable',
      reason: 'windows-archive',
      capabilities: { canCheck: true, canDownload: false, canSelfInstall: false },
    });
  });

  it('recognizes AppImage as self-managed and Snap as package-manager owned', () => {
    const appImage = composeDesktopUpdateShellRuntime(
      {
        currentVersion: '0.14.1',
        isPackaged: true,
        platform: 'linux',
        env: { APPIMAGE: '/home/user/MemoFlow.AppImage' },
      },
      { engine: new FakeEngine(), policy: { mode: 'manual' } },
    );

    const snap = composeDesktopUpdateShellRuntime(
      {
        currentVersion: '0.14.1',
        isPackaged: true,
        platform: 'linux',
        env: { SNAP: '/snap/memoflow/current' },
      },
      { engine: new FakeEngine(), policy: { mode: 'manual' } },
    );

    expect(appImage.installation).toMatchObject({
      owner: 'memoflow-direct',
      reason: 'direct-appimage',
    });
    expect(snap.installation).toMatchObject({
      owner: 'package-manager',
      reason: 'package-manager',
      capabilities: {
        canCheck: true,
        canDownload: false,
        canSelfInstall: false,
      },
    });
  });

  it.each([undefined, 'unknown', '../deb'])(
    'fails closed for absent or invalid Linux marker %s',
    (marker) => {
      const runtime = composeDesktopUpdateShellRuntime(
        {
          currentVersion: '0.14.1',
          isPackaged: true,
          platform: 'linux',
          resourcesPath: resourcesWithMarker(marker),
          env: {},
        },
        { engine: new FakeEngine(), policy: { mode: 'manual' } },
      );

      expect(runtime.installation).toMatchObject({
        owner: 'unsupported',
        reason: 'unknown-installation',
      });
    },
  );

  it.each(['deb', 'rpm'])('composes the %s marker as package-manager owned', async (marker) => {
    const engine = new FakeEngine();
    const runtime = composeDesktopUpdateShellRuntime(
      {
        currentVersion: '0.14.1',
        isPackaged: true,
        platform: 'linux',
        resourcesPath: resourcesWithMarker(marker),
        env: {},
      },
      { engine, policy: { mode: 'manual' } },
    );
    expect(runtime.installation).toMatchObject({
      owner: 'package-manager',
      reason: 'package-manager',
      capabilities: {
        canCheck: true,
        canBackgroundCheck: true,
        canDownload: false,
        canSelfInstall: false,
        canAutoDownload: false,
        installAuthority: 'package-manager',
      },
    });
    await runtime.coordinator.initialize();
    await runtime.coordinator.check();
    expect(engine.check).toHaveBeenCalledTimes(1);
    expect(engine.download).not.toHaveBeenCalled();
    expect(engine.prepare).not.toHaveBeenCalled();
    runtime.coordinator.destroy();
  });

  it.each([
    {
      env: { APPIMAGE: '/MemoFlow.AppImage', SNAP: '/snap/memoflow' },
      owner: 'memoflow-direct',
      reason: 'direct-appimage',
    },
    { env: { SNAP: '/snap/memoflow' }, owner: 'package-manager', reason: 'package-manager' },
  ])('preserves environment precedence over the deb marker: $reason', ({ env, owner, reason }) => {
    const runtime = composeDesktopUpdateShellRuntime(
      {
        currentVersion: '0.14.1',
        isPackaged: true,
        platform: 'linux',
        resourcesPath: resourcesWithMarker('deb'),
        env,
      },
      { engine: new FakeEngine(), policy: { mode: 'manual' } },
    );
    expect(runtime.installation).toMatchObject({ owner, reason });
  });

  it('does not claim direct macOS auto-update readiness without signed/notarized provenance', () => {
    const runtime = composeDesktopUpdateShellRuntime(
      {
        currentVersion: '0.14.1',
        isPackaged: true,
        platform: 'darwin',
        env: {},
      },
      { engine: new FakeEngine(), policy: { mode: 'manual' } },
    );

    expect(runtime.installation).toMatchObject({
      owner: 'unsupported',
      reason: 'untrusted-macos',
    });
  });

  it('honors Mac App Store ownership even before direct-signing provenance exists', () => {
    const runtime = composeDesktopUpdateShellRuntime(
      {
        currentVersion: '0.14.1',
        isPackaged: true,
        platform: 'darwin',
        isMacAppStore: true,
        env: {},
      },
      { engine: new FakeEngine(), policy: { mode: 'manual' } },
    );

    expect(runtime.installation).toMatchObject({
      owner: 'system-store',
      reason: 'system-store',
    });
  });
});

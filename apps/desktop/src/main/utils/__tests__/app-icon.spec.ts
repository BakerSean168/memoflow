import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { assetManifest } from '@memoflow/assets/manifest';
import { DESKTOP_TRAY_GUID, resolveTrayIcon, resolveWindowIconPath } from '../app-icon';
import { resolveAssetPath, resolveAssetPathFromKey } from '../asset-path';

// electron-builder ships these icon files as unpacked extra resources under
// <resources>/assets/images/logos. A packaged build without them falls back to
// an inline SVG that renders as a dark square in the Windows tray.
const PACKAGED_ICON_FILES = [
  'MemoFlow.ico',
  'MemoFlow-Tray-Windows-16.png',
  'MemoFlow-Tray-Windows-32.png',
  'MemoFlow-32.png',
  'MemoFlow-512.png',
] as const;

const PACKAGED_AUDIO_FILES = [
  'alert.wav',
  'default.wav',
  'error.wav',
  'reminder.wav',
  'success.wav',
] as const;

const originalPlatform = process.platform;
const originalIsPackaged = app.isPackaged;
const originalResourcesPath = process.resourcesPath;
const originalGetAppPath = app.getAppPath;

let resourcesRoot = '';
let workspaceRoot = '';

function overrideProperty(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
}

function packagedIconPath(fileName: string): string {
  return path.join(resourcesRoot, 'assets', 'images', 'logos', fileName);
}

function packagedAssetPath(...segments: string[]): string {
  return path.join(resourcesRoot, 'assets', ...segments);
}

describe('packaged Desktop icon resolution', () => {
  beforeEach(() => {
    resourcesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-packaged-resources-'));
    // An empty workspace root keeps the development fallback roots from
    // resolving the repository checkout, so only the packaged resources count.
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-packaged-workspace-'));
    const logosRoot = path.join(resourcesRoot, 'assets', 'images', 'logos');
    const avatarsRoot = path.join(resourcesRoot, 'assets', 'images', 'avatars');
    const notificationsRoot = path.join(resourcesRoot, 'assets', 'audio', 'notifications');
    fs.mkdirSync(logosRoot, { recursive: true });
    fs.mkdirSync(avatarsRoot, { recursive: true });
    fs.mkdirSync(notificationsRoot, { recursive: true });
    for (const fileName of PACKAGED_ICON_FILES) {
      fs.writeFileSync(path.join(logosRoot, fileName), 'icon-bytes');
    }
    fs.writeFileSync(path.join(avatarsRoot, 'profile1.png'), 'avatar-bytes');
    for (const fileName of PACKAGED_AUDIO_FILES) {
      fs.writeFileSync(path.join(notificationsRoot, fileName), 'audio-bytes');
    }
    overrideProperty(process, 'platform', 'win32');
    overrideProperty(process, 'resourcesPath', resourcesRoot);
    overrideProperty(app, 'isPackaged', true);
    vi.spyOn(process, 'cwd').mockReturnValue(workspaceRoot);
  });

  afterEach(() => {
    overrideProperty(process, 'platform', originalPlatform);
    overrideProperty(process, 'resourcesPath', originalResourcesPath);
    overrideProperty(app, 'isPackaged', originalIsPackaged);
    overrideProperty(app, 'getAppPath', originalGetAppPath);
    vi.restoreAllMocks();
    fs.rmSync(resourcesRoot, { recursive: true, force: true });
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  });

  it('resolves the packaged .ico file for the Windows tray and keeps the tray GUID', () => {
    const trayIcon = resolveTrayIcon();

    expect(trayIcon.guid).toBe(DESKTOP_TRAY_GUID);
    expect(trayIcon.image).toBe(packagedIconPath('MemoFlow.ico'));
  });

  it('resolves the packaged .ico file for the main window icon', () => {
    expect(resolveWindowIconPath()).toBe(packagedIconPath('MemoFlow.ico'));
  });

  it('resolves the packaged default avatar and notification sounds from the shared assets root', () => {
    expect(resolveAssetPathFromKey('images', 'defaultAvatar', assetManifest)).toBe(
      packagedAssetPath('images', 'avatars', 'profile1.png'),
    );
    expect(resolveAssetPathFromKey('audio', 'successSound', assetManifest)).toBe(
      packagedAssetPath('audio', 'notifications', 'success.wav'),
    );
  });

  it('falls back to the packaged assets root and warns when an asset is missing', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const fallbackPath = packagedAssetPath('images', 'avatars', 'missing.png');
      expect(resolveAssetPath('images/avatars/missing.png')).toBe(fallbackPath);
      expect(warnSpy).toHaveBeenCalledWith(
        '[assets] Asset not found, using fallback path:',
        fallbackPath,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('reports a missing packaged icon file and falls back to a generated tray image', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fs.rmSync(packagedIconPath('MemoFlow.ico'));

    try {
      const trayIcon = resolveTrayIcon();

      expect(trayIcon.guid).toBeUndefined();
      expect(typeof trayIcon.image).not.toBe('string');
      expect(errorSpy).toHaveBeenCalledWith(
        '[icons] Packaged build is missing the Windows tray icon file',
        expect.objectContaining({ iconPath: packagedIconPath('MemoFlow.ico') }),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('development Desktop asset resolution', () => {
  beforeEach(() => {
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-dev-workspace-'));
    const distRoot = path.join(workspaceRoot, 'packages', 'assets', 'dist');
    const logosRoot = path.join(distRoot, 'images', 'logos');
    const avatarsRoot = path.join(distRoot, 'images', 'avatars');
    const notificationsRoot = path.join(distRoot, 'audio', 'notifications');
    fs.mkdirSync(logosRoot, { recursive: true });
    fs.mkdirSync(avatarsRoot, { recursive: true });
    fs.mkdirSync(notificationsRoot, { recursive: true });
    fs.writeFileSync(path.join(logosRoot, 'MemoFlow-512.png'), 'icon-bytes');
    fs.writeFileSync(path.join(avatarsRoot, 'profile1.png'), 'avatar-bytes');
    fs.writeFileSync(path.join(notificationsRoot, 'alert.wav'), 'audio-bytes');
    overrideProperty(process, 'platform', 'linux');
    overrideProperty(process, 'resourcesPath', path.join(workspaceRoot, 'resources'));
    overrideProperty(app, 'isPackaged', false);
    overrideProperty(app, 'getAppPath', () => path.join(workspaceRoot, 'apps', 'desktop'));
    vi.spyOn(process, 'cwd').mockReturnValue(workspaceRoot);
  });

  afterEach(() => {
    overrideProperty(process, 'platform', originalPlatform);
    overrideProperty(process, 'resourcesPath', originalResourcesPath);
    overrideProperty(app, 'isPackaged', originalIsPackaged);
    overrideProperty(app, 'getAppPath', originalGetAppPath);
    vi.restoreAllMocks();
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  });

  it('resolves the window icon, default avatar and notification sound from the development assets dist tree', () => {
    const distRoot = path.join(workspaceRoot, 'packages', 'assets', 'dist');

    expect(resolveWindowIconPath()).toBe(
      path.join(distRoot, 'images', 'logos', 'MemoFlow-512.png'),
    );
    expect(resolveAssetPathFromKey('images', 'defaultAvatar', assetManifest)).toBe(
      path.join(distRoot, 'images', 'avatars', 'profile1.png'),
    );
    expect(resolveAssetPathFromKey('audio', 'alertSound', assetManifest)).toBe(
      path.join(distRoot, 'audio', 'notifications', 'alert.wav'),
    );
  });
});

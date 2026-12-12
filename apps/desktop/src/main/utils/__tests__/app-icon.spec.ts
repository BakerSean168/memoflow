import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { DESKTOP_TRAY_GUID, resolveTrayIcon, resolveWindowIconPath } from '../app-icon';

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

const originalPlatform = process.platform;
const originalIsPackaged = app.isPackaged;
const originalResourcesPath = process.resourcesPath;

let resourcesRoot = '';
let workspaceRoot = '';

function overrideProperty(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
}

function packagedIconPath(fileName: string): string {
  return path.join(resourcesRoot, 'assets', 'images', 'logos', fileName);
}

describe('packaged Desktop icon resolution', () => {
  beforeEach(() => {
    resourcesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-packaged-resources-'));
    // An empty workspace root keeps the development fallback roots from
    // resolving the repository checkout, so only the packaged resources count.
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memoflow-packaged-workspace-'));
    const logosRoot = path.join(resourcesRoot, 'assets', 'images', 'logos');
    fs.mkdirSync(logosRoot, { recursive: true });
    for (const fileName of PACKAGED_ICON_FILES) {
      fs.writeFileSync(path.join(logosRoot, fileName), 'icon-bytes');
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

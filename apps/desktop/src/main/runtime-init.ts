import { app, dialog } from 'electron';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { configureDesktopDisplay } from './lifecycle/desktop-display';
import { LoggerFactory, createLogger } from '@memoflow/utils/logger';
import { WinstonLogger } from '@memoflow/utils/winston';
import { resolveDesktopStorageRoots, createSharedPathResolver } from './paths';
import { configureDesktopStorage } from './storage-bootstrap';
import type { SharedPathResolver } from './paths';

// Select Ozone before WindowManager/nativeTheme imports initialize the Linux toolkit.
configureDesktopDisplay(app.commandLine);

if (process.platform !== 'win32' && process.platform !== 'linux' && process.platform !== 'darwin') {
  throw new Error('Unsupported desktop storage platform');
}
// Resolve junctions through the nearest existing parent without creating anything.
function canonicalStoragePath(value: string): string {
  try {
    return realpathSync.native(value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = path.dirname(value);
    if (parent === value) throw error;
    return path.join(canonicalStoragePath(parent), path.basename(value));
  }
}

function resolveStartupStorage(platform: 'win32' | 'darwin' | 'linux') {
  try {
    // The staged asar manifest, not the executable name or an environment
    // toggle, distinguishes Developer from the normal packaged release.
    const packagedDeveloper =
      app.isPackaged &&
      JSON.parse(readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8'))
        .memoflowDeveloperPackage === true;
    return resolveDesktopStorageRoots({
      platform,
      packagedDeveloper,
      canonicalPath: canonicalStoragePath,
      channel:
        process.env.NODE_ENV === 'test' || process.env.VITEST === 'true'
          ? 'test'
          : app.isPackaged
            ? 'production'
            : 'development',
      home: app.getPath('home'),
      env: process.env,
      knownFolder: (folder) => (folder === 'roamingAppData' ? app.getPath('appData') : undefined),
      // Electron's getPath typings have no localAppData key. Resolve Local independently
      // from LOCALAPPDATA through the provider's env fallback; never derive it from Roaming.
    });
  } catch (error) {
    dialog.showErrorBox(
      'MemoFlow could not start',
      error instanceof Error ? error.message : String(error),
    );
    app.exit(1);
    throw error;
  }
}
export const desktopStorageRoots = resolveStartupStorage(process.platform);
configureDesktopStorage(app, desktopStorageRoots);
const sharedResolver = createSharedPathResolver(desktopStorageRoots);

// Configure logging to the new logs directory
process.env.LOG_DIR = sharedResolver.logsDir;

LoggerFactory.registerProvider((context) => new WinstonLogger(context));
LoggerFactory.configure({ enableInProduction: true, level: 'info' });

const logger = createLogger('DesktopRuntime');
logger.info('Desktop display backend', {
  platform: process.platform,
  waylandAvailable: Boolean(process.env.WAYLAND_DISPLAY),
  sessionType: process.env.XDG_SESSION_TYPE ?? null,
  ozonePlatform: app.commandLine.getSwitchValue('ozone-platform') || 'auto',
});

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception in Electron main process', error);
});

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled rejection in Electron main process', reason);
});

app.on('render-process-gone', (_event, _webContents, details) => {
  logger.error('Renderer process exited unexpectedly', details);
});

export function getSharedPathResolver(): SharedPathResolver {
  return sharedResolver;
}

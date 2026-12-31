import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { app, dialog, nativeImage, powerMonitor, safeStorage, shell } from 'electron';
import { z } from 'zod';
import type { T3ProfileConnection } from '../runtime/t3-profile';
import { isStableOriginUrl } from './t3-stable-origin';
import { createLogger } from '@memoflow/utils/logger';

const logger = createLogger('T3WebBridge');

export async function hasSecureCatalog() {
  return (
    (await safeStorage.isAsyncEncryptionAvailable().catch(() => false)) &&
    (process.platform !== 'linux' ||
      !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()))
  );
}

const maxBytes = 4 * 1024 * 1024;
const badge = z.object({
  count: z.number().int().min(0).max(99999),
  image: z.string().max(32768).nullable(),
});
const drag = z.strictObject({
  environmentId: z.string(),
  path: z.string().max(4096),
});

async function readDocument(file: string, secure: boolean) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > maxBytes * 2) throw new Error('Invalid document');
    const data = await readFile(file);
    const raw = secure
      ? (await safeStorage.decryptStringAsync(data)).result
      : data.toString('utf8');
    return secure ? raw : JSON.parse(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('T3 storage unavailable');
  }
}

async function writeDocument(file: string, secure: boolean, value: unknown, valid: () => boolean) {
  const raw = secure ? value : JSON.stringify(value);
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > maxBytes) return false;
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const temp = file + '.' + randomUUID();
  try {
    await writeFile(temp, secure ? await safeStorage.encryptStringAsync(raw) : raw, {
      flag: 'wx',
      mode: 0o600,
    });
    if (!valid()) return false;
    await rename(temp, file);
    return true;
  } finally {
    await rm(temp, { force: true });
  }
}

async function pick(owner: Electron.BrowserWindow, action: string, valid: () => boolean) {
  const themes = action === 'pickThemeFiles';
  const folder = action === 'pickFolder';
  const { canceled, filePaths } = await dialog.showOpenDialog(owner, {
    properties: folder
      ? ['openDirectory']
      : themes
        ? ['openFile', 'multiSelections']
        : ['openFile'],
    filters: folder
      ? []
      : themes
        ? [{ name: 'Themes', extensions: ['json', 'jsonc'] }]
        : [
            {
              name: 'Images',
              extensions: ['png', 'ico', 'jpg', 'jpeg', 'webp', 'svg', 'gif'],
            },
          ],
  });
  if (canceled || !valid() || !filePaths.length || filePaths.length > 32) return null;
  if (!themes) return filePaths[0];
  const files = [];
  let remaining = maxBytes;
  for (const file of filePaths) {
    if (!valid() || !/\.jsonc?$/i.test(file)) return null;
    const info = await lstat(file);
    if (!info.isFile() || info.size > remaining) return null;
    remaining -= info.size;
    files.push({
      name: path.basename(file),
      size: info.size,
      text: await readFile(file, 'utf8'),
    });
  }
  return valid() ? files : null;
}

export function bindT3Web(
  web: Electron.WebContents,
  owner: Electron.BrowserWindow,
  connection: T3ProfileConnection,
  current: () => boolean,
  active: () => boolean,
  refresh: () => Promise<void>,
) {
  const local = () => {
    if (!current() || connection.signal.aborted || web.isDestroyed() || owner.isDestroyed())
      return false;
    const url = URL.parse(web.getURL());
    if (!url) return false;
    // The page is served from the stable scheme (#1984); only its own document
    // and app routes may use the bridge, never the backend API/WS/asset paths.
    if (isStableOriginUrl(web.getURL())) return !/^\/(api|ws|assets)(\/|$)/.test(url.pathname);
    return (
      url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      url.origin === connection.httpBaseUrl &&
      !url.username &&
      !url.password &&
      !/^\/(api|ws|assets)(\/|$)/.test(url.pathname)
    );
  };
  const resume = () => {
    if (local()) web.send('memoflow:t3-resume');
  };
  powerMonitor.on('resume', resume);
  let badged = false;
  function setBadge(count: number, image: string | null) {
    if (process.platform === 'win32') {
      if (!owner.isDestroyed())
        owner.setOverlayIcon(
          count && image ? nativeImage.createFromDataURL(image) : null,
          String(count),
        );
    } else app.setBadgeCount(count);
    badged = count > 0;
  }
  web.once('destroyed', () => {
    powerMonitor.removeListener('resume', resume);
    if (badged) setBadge(0, null);
  });
  let picking = false;
  let nextRefresh = 0;
  web.ipc.handle('memoflow:t3-web', async (event, action: unknown, value: unknown) => {
    const frame = event.senderFrame;
    const valid = () =>
      local() &&
      event.sender === web &&
      !!frame &&
      frame === web.mainFrame &&
      frame.url === web.getURL();
    const visible = () => valid() && active();
    if (!valid()) return null;
    // Mint a bearer token for the stable-origin page's backend calls (#1984).
    // The credential never leaves the main process; only the access token is
    // returned to the trusted page frame. A missing bearer source (no token
    // provider on this connection) and a failed mint are both "no bearer" to
    // the page — it must not mistake either for a hard auth failure — but they
    // are different conditions to diagnose, so keep them apart in the log.
    if (action === 'getLocalEnvironmentBearerToken') {
      if (!connection.bearerToken) {
        logger.warn('T3 bearer request without a token source', {
          partition: web.session.storagePath,
        });
        return null;
      }
      try {
        const token = await connection.bearerToken();
        if (!valid()) return null;
        return token;
      } catch (error) {
        logger.warn('T3 bearer mint failed', {
          partition: web.session.storagePath,
          reason: error instanceof Error ? error.name : typeof error,
        });
        return null;
      }
    }
    // Everything below is only for the main frame of the trusted page origin
    // (frame === web.mainFrame and frame.url === web.getURL()).
    const secure = action === 'getConnectionCatalog' || action === 'setConnectionCatalog';
    if (secure || action === 'getClientSettings' || action === 'setClientSettings') {
      const root = web.session.storagePath;
      if (!root || (secure && !(await hasSecureCatalog())))
        throw new Error('T3 storage unavailable');
      if (!valid()) return null;
      const file = path.join(root, secure ? 't3-catalog.enc' : 't3-client-settings.json');
      if (action === 'getConnectionCatalog' || action === 'getClientSettings') {
        const result = await readDocument(file, secure);
        return valid() ? result : null;
      }
      try {
        if (await writeDocument(file, secure, value, valid)) return true;
      } catch {
        /* Never propagate native paths or document contents to Web. */
      }
      throw new Error('T3 storage write failed');
    }
    try {
      if (action === 'refreshSession') {
        if (Date.now() < nextRefresh) return false;
        nextRefresh = Date.now() + 5000;
        await refresh();
        return valid();
      }
      if (!visible()) return null;
      switch (action) {
        case 'pickFolder':
        case 'pickThemeFiles':
        case 'pickProjectFavicon':
          if (picking) return null;
          picking = true;
          try {
            return await pick(owner, action, visible);
          } finally {
            picking = false;
          }
        case 'openExternal': {
          const url = typeof value === 'string' && value.length <= 8192 && URL.parse(value);
          if (!url || url.protocol !== 'https:' || url.username || url.password) return false;
          await shell.openExternal(url.href);
          return true;
        }
        case 'setNotificationBadge': {
          const { count, image } = badge.parse(value);
          if (image && !image.startsWith('data:image/png;base64,iVBORw0KGgo')) return false;
          setBadge(count, image);
          return true;
        }
        case 'startFileDrag': {
          const file = drag.parse(value);
          if (
            file.environmentId !== connection.environmentId ||
            !path.isAbsolute(file.path) ||
            /^[\\/]{2}/.test(file.path) ||
            !(await lstat(file.path)).isFile()
          )
            return false;
          const icon = await app.getFileIcon(file.path);
          if (!visible() || icon.isEmpty()) return false;
          web.startDrag({ file: file.path, icon });
          return true;
        }
        default:
          return null;
      }
    } catch {
      return null;
    }
  });
}

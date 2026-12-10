import { BrowserWindow, ipcMain, protocol, session } from 'electron';
import { PLUGIN_UI_SCHEME } from '@memoflow/plugin-contracts';
import type { PluginUiHostPorts } from './plugin-ui-runtime';

/**
 * Must run before `app.ready`: marks the scheme as standard/secure so relative
 * URLs resolve. The sandboxed document keeps an opaque origin, so ES module
 * requests also need a CORS-enabled scheme.
 */
export function registerPluginUiSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: PLUGIN_UI_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}

/**
 * Binds the plugin UI runtime to the Profile partition (the main window uses
 * `persist:profile-*`, so the default session's protocol would be invisible).
 */
export function createElectronPluginUiHost(partition: string): PluginUiHostPorts {
  const target = session.fromPartition(partition).protocol;
  return {
    protocol: {
      handle(scheme, handler) {
        // A profile can be re-entered after a partial teardown; replace instead of throwing.
        try {
          target.unhandle(scheme);
        } catch {
          // Nothing was bound yet.
        }
        target.handle(scheme, async (request) => {
          const response = await handler({
            url: request.url,
            method: request.method,
          });
          return new Response(response.body ? new Uint8Array(response.body) : null, {
            status: response.status,
            headers: response.headers,
          });
        });
      },
      unhandle(scheme) {
        try {
          target.unhandle(scheme);
        } catch {
          // Nothing was bound.
        }
      },
    },
    ipc: {
      handle(channel, listener) {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, listener);
      },
      removeHandler(channel) {
        ipcMain.removeHandler(channel);
      },
      send(channel, payload) {
        for (const window of BrowserWindow.getAllWindows()) {
          if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
          window.webContents.send(channel, payload);
        }
      },
    },
  };
}

import { contextBridge, ipcRenderer } from 'electron';

const origin = process.argv.find((arg) => arg.startsWith('--memoflow-t3-origin='))?.split('=')[1];
if (
  process.isMainFrame &&
  origin &&
  location.origin === origin &&
  location.protocol === 'http:' &&
  location.hostname === '127.0.0.1' &&
  !/^\/(api|ws|assets)(\/|$)/.test(location.pathname)
) {
  if (process.argv.includes('--memoflow-t3-chat')) {
    contextBridge.exposeInMainWorld('memoFlowReferences', (request: unknown) =>
      ipcRenderer.invoke('memoflow:t3-references', request),
    );
  }
  const invoke = (action: string, value?: unknown) =>
    ipcRenderer.invoke('memoflow:t3-web', action, value);
  let dragUntil = 0;
  window.addEventListener(
    'dragstart',
    (event) => {
      if (event.isTrusted) dragUntil = performance.now() + 1000;
    },
    true,
  );
  window.addEventListener(
    'dragend',
    () => {
      dragUntil = 0;
    },
    true,
  );
  contextBridge.exposeInMainWorld('memoFlowT3', {
    refreshSession: () => invoke('refreshSession'),
    getClientSettings: () => invoke('getClientSettings'),
    setClientSettings: (settings: unknown) => invoke('setClientSettings', settings),
    catalog: process.argv.includes('--memoflow-t3-secure-catalog')
      ? {
          getConnectionCatalog: () => invoke('getConnectionCatalog'),
          setConnectionCatalog: (raw: string) => invoke('setConnectionCatalog', raw),
        }
      : undefined,
    pickFolder: () => invoke('pickFolder'),
    pickProjectFavicon: () => invoke('pickProjectFavicon'),
    pickThemeFiles: () => invoke('pickThemeFiles'),
    openExternal: (url: string) => invoke('openExternal', url),
    getClientPlatform: () => process.platform,
    setNotificationBadge: (badge: unknown) => invoke('setNotificationBadge', badge),
    startFileDrag: (file: unknown) => {
      if (performance.now() >= dragUntil) return Promise.resolve(false);
      dragUntil = 0;
      return invoke('startFileDrag', file);
    },
    onSystemResume: (callback: () => void) => {
      const resume = () => callback();
      ipcRenderer.on('memoflow:t3-resume', resume);
      return () => ipcRenderer.removeListener('memoflow:t3-resume', resume);
    },
    // Main process heartbeat while a native T3 view covers the shell (macOS
    // throttles the occluded renderer's timers, not message tasks).
    onLayoutWake: (callback: () => void) => {
      const wake = () => callback();
      ipcRenderer.on('memoflow:t3-layout-wake', wake);
      return () => ipcRenderer.removeListener('memoflow:t3-layout-wake', wake);
    },
  });
}

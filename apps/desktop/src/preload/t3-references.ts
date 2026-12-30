import { contextBridge, ipcRenderer } from 'electron';

const arg = (name: string) =>
  process.argv
    .find((value) => value.startsWith(`--${name}=`))
    ?.split('=')
    .slice(1)
    .join('=');

// The page is served from the stable scheme (#1984); the real backend URLs ride
// in additionalArguments so the T3 client can reach the backend directly.
const origin = arg('memoflow-t3-origin');
const httpBase = arg('memoflow-t3-http-base');
const wsBase = arg('memoflow-t3-ws-base');

const isStableOrigin =
  !!origin &&
  location.origin === origin &&
  location.protocol === 'memoflow-t3:' &&
  location.host === 'app';

if (process.isMainFrame && isStableOrigin && !/^\/(api|ws|assets)(\/|$)/.test(location.pathname)) {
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
  const bridge = {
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
  };
  contextBridge.exposeInMainWorld('memoFlowT3', bridge);

  // Upstream T3's desktop client detects and drives the native shell through
  // `window.desktopBridge`. MemoFlow's stable-origin page provides the same
  // surface so the client uses the desktop bootstrap (bearer auth, direct
  // backend URLs) instead of falling back to its own page origin (#1984).
  contextBridge.exposeInMainWorld('desktopBridge', {
    ...bridge,
    getLocalEnvironmentBootstraps: () =>
      httpBase && wsBase
        ? [{ id: 'primary', label: 'Local', httpBaseUrl: httpBase, wsBaseUrl: wsBase }]
        : [],
    getLocalEnvironmentBearerToken: () => invoke('getLocalEnvironmentBearerToken'),
    getLocalEnvironmentEnabled: () => true,
    getConnectionCatalog: () => invoke('getConnectionCatalog'),
    setConnectionCatalog: (raw: string) => invoke('setConnectionCatalog', raw),
  });
}

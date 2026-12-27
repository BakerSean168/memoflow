import { loadEnv } from 'vite';
import profiles from './profiles.json' with { type: 'json' };

/** Only client and development server settings belong in the Vite/Electron launch environment. */
export function loadClientEnv(mode: string, workspaceRoot: string): Record<string, string> {
  const env = loadEnv(mode, workspaceRoot, [
    'VITE_',
    'MEMOFLOW_VITE_',
    'MEMOFLOW_WEB_URL',
    'MEMOFLOW_API_URL',
    'PROXY_TARGET_URL',
    'API_URL',
    'API_BASE_URL',
    'API_DOMAIN',
    'WEB_APP_URL',
  ]);
  if (mode !== 'development') return env;
  const host = profiles.profiles['host-dev'];
  return {
    VITE_DEV_PORT: String(host.ports.web),
    PROXY_TARGET_URL: env.API_URL || host.urls.api,
    MEMOFLOW_WEB_URL: host.urls.web,
    MEMOFLOW_VITE_BUNDLED_DEV: 'true',
    MEMOFLOW_VITE_BUNDLED_DEV_LAZY: 'false',
    ...env,
  };
}

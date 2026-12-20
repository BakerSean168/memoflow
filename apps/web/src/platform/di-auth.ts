import type { App } from 'vue';
import { createCloudAuthHttpClient, createExternalAgentHttpClient } from '@memoflow/cloud-auth';
import {
  AUTH_SERVICE_KEY,
  EXTERNAL_AGENT_SERVICE_KEY,
  installAccountUiHost,
} from '@memoflow/app-vue/di';
import { AUTH_WEB_SERVICE_KEY } from '../auth/service';
import { handleWebSessionInvalid, webExpectedIdentity } from './http';
import { getWebRuntime } from './mobile/runtime';

export function installAuthServices(app: App): void {
  // `/auth` is its own composition root: it mounts AuthApp without the
  // app-vue root entry, so the Account UI host must be provided here before
  // WebAuthView setup calls `usePassword()` → `useAccountUiHost()`.
  installAccountUiHost(app);
  const runtime = getWebRuntime();
  const client = createCloudAuthHttpClient({
    baseUrl: runtime.authBaseUrl,
    // Mobile resolves the selected server per request.
    baseUrlProvider: () => getWebRuntime().authBaseUrl,
    tokenProvider: getWebRuntime().tokenProvider,
    onTokenReceived: (token) => getWebRuntime().persistToken(token),
    credentials: runtime.withCredentials ? 'include' : 'omit',
    expectedIdentityProvider: webExpectedIdentity,
    onUnauthorized: handleWebSessionInvalid,
  });
  app.provide(AUTH_WEB_SERVICE_KEY, client);
  // The unified password mutation path (usePassword → authentication store
  // receipt) drives the same cloud auth client.
  app.provide(AUTH_SERVICE_KEY, client);
  app.provide(
    EXTERNAL_AGENT_SERVICE_KEY,
    createExternalAgentHttpClient(runtime.authBaseUrl, {
      baseUrlProvider: () => runtime.authBaseUrl,
      expectedIdentityProvider: webExpectedIdentity,
      tokenProvider: runtime.tokenProvider,
      credentials: runtime.withCredentials ? 'include' : 'omit',
    }),
  );
}

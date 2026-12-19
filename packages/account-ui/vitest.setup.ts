import { config } from '@vue/test-utils';
import { beforeAll } from 'vitest';

// Resolve the real host after each spec's hoisted mocks have been registered,
// then provide it through the same Vue provide/inject seam production uses.
beforeAll(async () => {
  // Load after each spec's hoisted mocks are registered so the host key resolves
  // against the same module instance the specs inject through.
  const { ACCOUNT_UI_HOST_KEY } = await import('./src/account-ui-host');
  const { createAccountUiHost } = await import('@account-ui-test-host/di/account-ui-host');
  const host = createAccountUiHost();
  config.global.provide = {
    ...(config.global.provide ?? {}),
    [ACCOUNT_UI_HOST_KEY as symbol]: host,
  };
}, 60_000);

import { config } from '@vue/test-utils';
import { beforeAll } from 'vitest';

// Resolve the real host after each spec's hoisted mocks have been registered,
// then provide it through the same Vue provide/inject seam production uses.
beforeAll(async () => {
  // Load after each spec's hoisted mocks are registered so the host key resolves
  // against the same module instance the specs inject through.
  const { REPOSITORY_UI_HOST_KEY } = await import('./src/repository-ui-host');
  const { createRepositoryUiHost } = await import('@repository-ui-test-host/di/repository-ui-host');
  const host = createRepositoryUiHost();
  config.global.provide = {
    ...(config.global.provide ?? {}),
    [REPOSITORY_UI_HOST_KEY as symbol]: host,
  };
}, 60_000);

import { config } from '@vue/test-utils';
import { beforeAll } from 'vitest';

// Resolve the real host after each spec's hoisted mocks have been registered,
// then provide it through the same Vue provide/inject seam production uses.
beforeAll(async () => {
  // Load after each spec's hoisted mocks are registered so the host key resolves
  // against the same module instance the specs inject through.
  const { AI_UI_HOST_KEY } = await import('./src/ai-ui-host');
  const { createAiUiHost } = await import('@ai-ui-test-host/di/ai-ui-host');
  const host = createAiUiHost();
  config.global.provide = {
    ...(config.global.provide ?? {}),
    [AI_UI_HOST_KEY as symbol]: host,
  };
}, 60_000);

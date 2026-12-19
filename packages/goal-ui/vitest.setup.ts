import { config } from '@vue/test-utils';
import { beforeAll } from 'vitest';

// Resolve the real host after each spec's hoisted mocks have been registered,
// then provide it through the same Vue provide/inject seam production uses.
beforeAll(async () => {
  // Load after each spec's hoisted mocks are registered so the host key resolves
  // against the same module instance the specs inject through.
  const { GOAL_UI_HOST_KEY } = await import('./src/goal-ui-host');
  const { createGoalUiHost } = await import('@goal-ui-test-host/di/goal-ui-host');
  const host = createGoalUiHost();
  config.global.provide = {
    ...(config.global.provide ?? {}),
    [GOAL_UI_HOST_KEY as symbol]: host,
  };
}, 60_000);

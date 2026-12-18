import { config } from '@vue/test-utils';
import { beforeAll } from 'vitest';
import { ROUTINE_UI_HOST_KEY } from './src/routine-ui-host';

// Resolve the real host after each spec's hoisted mocks have been registered,
// then provide it through the same Vue provide/inject seam production uses.
beforeAll(async () => {
  const { createRoutineUiHost } = await import('@routine-ui-test-host/di/routine-ui-host');
  const host = createRoutineUiHost();
  config.global.provide = {
    ...(config.global.provide ?? {}),
    [ROUTINE_UI_HOST_KEY as symbol]: host,
  };
}, 60_000);

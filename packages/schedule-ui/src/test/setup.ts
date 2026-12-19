import { config } from '@vue/test-utils';
import { beforeAll } from 'vitest';
import '@schedule-ui-test-host/test/setup';

// Resolve the real host after each spec's hoisted mocks have been registered,
// then provide it through the same Vue provide/inject seam production uses.
beforeAll(async () => {
  const { SCHEDULE_UI_HOST_KEY } = await import('../schedule-ui-host');
  const { createScheduleUiTestHost } = await import('./test-host');
  const host = createScheduleUiTestHost();
  config.global.provide = {
    ...(config.global.provide ?? {}),
    [SCHEDULE_UI_HOST_KEY as symbol]: host,
  };
}, 60_000);

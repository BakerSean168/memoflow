import { config } from '@vue/test-utils';
import { beforeAll } from 'vitest';
import { NOTIFICATION_UI_HOST_KEY } from './src/notification-ui-host';

// Resolve the real host after each spec's hoisted mocks have been registered,
// then provide it through the same Vue provide/inject seam production uses.
beforeAll(async () => {
  const { createNotificationUiHost } =
    await import('@notification-ui-test-host/di/notification-ui-host');
  const host = createNotificationUiHost();
  config.global.provide = {
    ...(config.global.provide ?? {}),
    [NOTIFICATION_UI_HOST_KEY as symbol]: host,
  };
}, 60_000);

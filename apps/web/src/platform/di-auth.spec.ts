import { createApp, inject } from 'vue';
import { describe, expect, it } from 'vitest';
import { ACCOUNT_UI_HOST_KEY } from '@memoflow/account-ui/host';
import { installAuthServices } from './di-auth';

/**
 * `/auth` is its own renderer composition root and never imports the app-vue
 * entry, so nothing else in that boot path provides the Account UI host.
 * WebAuthView's setup reads `useAccountUiHost()` through `usePassword`, which
 * used to throw and leave the auth page blank.
 */
describe('auth composition root', () => {
  it('provides the Account UI host before the auth surfaces mount', () => {
    const app = createApp({});
    installAuthServices(app);

    const accountHost = app.runWithContext(() => inject(ACCOUNT_UI_HOST_KEY, null));
    expect(accountHost).toBeDefined();
    expect(accountHost.useStrictInject).toBeTypeOf('function');
    expect(accountHost.AUTH_SERVICE_KEY).toBeDefined();
  });
});

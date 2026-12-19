/**
 * Test-only host binding for the extracted Settings UI package.
 *
 * The specs exercise the real renderer binding owned by app-vue, reached through the
 * `@setting-ui-test-host/*` alias. Production sources never import app-vue.
 */
import { config } from '@vue/test-utils';
import { beforeAll } from 'vitest';
import { installSettingUiHost } from '@setting-ui-test-host/di/setting-ui-host';

// Resolve the real host after each spec's hoisted mocks have been registered,
// then provide it through the same Vue provide/inject seam production uses.
beforeAll(async () => {
  // App-vue owns the key import; this test-only app adapter captures the same
  // provide call into the shared test provide map.
  const { installAiUiHost } = await import('@setting-ui-test-host/di/ai-ui-host');
  const provide = (key: symbol, value: unknown) => {
    config.global.provide = {
      ...(config.global.provide ?? {}),
      [key]: value,
    };
  };
  installAiUiHost({
    provide,
  } as unknown as Parameters<typeof installAiUiHost>[0]);
}, 60_000);

installSettingUiHost();

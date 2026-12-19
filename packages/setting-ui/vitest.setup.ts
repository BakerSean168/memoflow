/**
 * Test-only host binding for the extracted Settings UI package.
 *
 * The specs exercise the real renderer binding owned by app-vue, reached through the
 * `@setting-ui-test-host/*` alias. Production sources never import app-vue.
 */
import { config } from '@vue/test-utils';
import { beforeAll } from 'vitest';
import { installSettingUiHost } from '@setting-ui-test-host/di/setting-ui-host';

// Resolve the real AI host after each spec's hoisted mocks have been registered,
// then provide it through the same Vue provide/inject seam production uses.
beforeAll(async () => {
  const { AI_UI_HOST_KEY } = await import('../ai-ui/src/ai-ui-host');
  const { createAiUiHost } = await import('@setting-ui-test-host/di/ai-ui-host');
  const host = createAiUiHost();
  config.global.provide = {
    ...(config.global.provide ?? {}),
    [AI_UI_HOST_KEY as symbol]: host,
  };
}, 60_000);

installSettingUiHost();

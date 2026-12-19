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
  // ai-ui specs that exercise Goal workflow composables mount surfaces that
  // resolve the Goal host through provide/inject (#1677 决策 2). Resolve both
  // the key and the host through the app-vue test seam alias: importing
  // `@memoflow/goal-ui` directly from this package would cross a tier:ui
  // module boundary.
  const { GOAL_UI_HOST_KEY, createGoalUiHost } = await import('@ai-ui-test-host/di/goal-ui-host');
  const goalHost = createGoalUiHost();
  // Settings surfaces rendered from ai-ui (e.g. AddProviderInstanceDialog) also
  // resolve their host through the same app-vue test seam.
  const { SETTING_UI_HOST_KEY, createSettingUiHost } =
    await import('@ai-ui-test-host/di/setting-ui-host');
  const settingHost = createSettingUiHost();
  config.global.provide = {
    ...(config.global.provide ?? {}),
    [AI_UI_HOST_KEY as symbol]: host,
    [GOAL_UI_HOST_KEY as symbol]: goalHost,
    [SETTING_UI_HOST_KEY as symbol]: settingHost,
  };
}, 60_000);

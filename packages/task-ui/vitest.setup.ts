/**
 * Test-only host binding for the Task UI package.
 *
 * The specs exercise the real renderer binding owned by app-vue, reached through the
 * `@task-ui-test-host/*` alias. Production sources never import app-vue.
 *
 * The host is provided through the same Vue provide/inject seam production uses,
 * so every mounted Task consumer resolves it inside its own setup scope
 * (#1677 决策 2).
 */
import { config } from '@vue/test-utils';
import { beforeAll } from 'vitest';

beforeAll(async () => {
  const { TASK_UI_HOST_KEY } = await import('./src/task-ui-host');
  const { createTaskUiHost } = await import('@task-ui-test-host/di/task-ui-host');
  const taskHost = createTaskUiHost();
  config.global.provide = {
    ...(config.global.provide ?? {}),
    [TASK_UI_HOST_KEY as symbol]: taskHost,
  };
}, 60_000);

/**
 * Shared mount helpers for Task Query Cache composable specs.
 * 任务 Query Cache composable 测试的共享挂载 helper。
 */

import { defineComponent, h, type DefineComponent } from 'vue';
import { config, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { createPinia, setActivePinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { TASK_UI_HOST_KEY } from '../task-ui-host';
import type { ServerStateRuntime, TaskUiHost } from '../task-ui-host';

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      errors: { unknown: 'Unexpected error', VALIDATION_ERROR: 'Please check your input' },
      task: {
        error: {
          operationFailed: 'Task operation failed',
          loadTemplatesFailed: 'Could not load task templates',
          createFailed: 'Could not create task template',
          createSuccess: 'Task template created',
          createPlanWithTodayInstanceSuccess:
            "Task template created and today's instance generated ({count})",
          createPlanWithoutTodayInstanceSuccess:
            "Task template created without today's instance ({count})",
          createQuickTaskWithTodayInstanceSuccess: 'Quick task created for today ({count})',
          createQuickTaskWithoutTodayInstanceSuccess:
            "Quick task created, but today's pending task was not generated ({count})",
          updateFailed: 'Could not update task template',
          updateSuccess: 'Task template updated',
          deleteFailed: 'Could not delete task template',
          deleteSuccess: 'Task template deleted',
          activateFailed: 'Could not activate task template',
          activateSuccess: 'Task template activated',
          pauseFailed: 'Could not pause task template',
          pauseSuccess: 'Task template paused',
          archiveFailed: 'Could not archive task template',
          archiveSuccess: 'Task template archived',
          abandonFailed: 'Could not end task template',
          abandonSuccess: 'Task template ended',
        },
      },
    },
  },
});

export interface MountTaskComposableOptions {
  service: Record<string, unknown>;
  /**
   * The scoped Task host the composable resolves through provide/inject
   * (#1677 决策 2). Defaults to the host the package's test setup provides
   * globally; pass one explicitly only to override it.
   */
  host?: TaskUiHost;
  runtime?: ServerStateRuntime;
  /** Static identity scope, or a live resolver (tests that switch identity mid-mutation). */
  identityScope?: string | (() => string);
}

/**
 * Read the globally provided Task host.
 *
 * The package's `vitest.setup.ts` installs it through the same Vue
 * provide/inject seam production uses, so this helper never needs a
 * module-level singleton.
 */
function resolveTaskHost(): TaskUiHost {
  const provided = (config.global.provide ?? {}) as Record<symbol, TaskUiHost | undefined>;
  const host = provided[TASK_UI_HOST_KEY as unknown as symbol];
  if (!host) {
    throw new Error(
      'TaskUiHost is not provided. The task-ui test setup must install it before mounting a composable.',
    );
  }
  return host;
}

export function mountTaskComposable<T>(
  factory: () => T,
  options: MountTaskComposableOptions,
): { api: T; runtime: ServerStateRuntime } {
  let api!: T;
  const host = options.host ?? resolveTaskHost();
  const runtime = options.runtime ?? host.createTestServerStateRuntime();
  const pinia = createPinia();
  setActivePinia(pinia);

  const providedIdentityScope = options.identityScope;
  const resolveIdentityScope: () => string =
    typeof providedIdentityScope === 'function'
      ? providedIdentityScope
      : () => providedIdentityScope ?? 'identity-1';

  const Host = defineComponent({
    setup() {
      api = factory();
      return () => h('div');
    },
  }) as DefineComponent<object, object, object>;

  mount(Host, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: runtime.queryClient }], pinia, i18n],
      provide: {
        [TASK_UI_HOST_KEY as symbol]: host,
        [host.TASK_SERVICE_KEY as symbol]: options.service,
        [host.SERVER_STATE_RUNTIME_KEY]: runtime,
        [host.SERVER_STATE_IDENTITY_SCOPE_KEY]: resolveIdentityScope,
      },
    },
  });

  return { api, runtime };
}

export { i18n };

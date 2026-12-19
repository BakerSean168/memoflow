/**
 * Schedule UI host binding (renderer composition root).
 *
 * `@memoflow/schedule-ui` owns the Schedule surfaces but must not import
 * `@memoflow/app-vue`: DI keys, server-state runtime, product time, shared
 * presentation components and cross-domain facades stay owned here. This module
 * is the single place where those implementations are provided to the package.
 */
import { SCHEDULE_UI_HOST_KEY, type ScheduleUiHost } from '@memoflow/schedule-ui/host';
import type { App } from 'vue';
import {
  ProductDatePicker,
  ProductDateTimePicker,
  ProductDialogShell,
  ProductEditorFrame,
  ProductInlineValidation,
  ProductPropertyChip,
  ProductSurfaceHeader,
  ResponsivePrimaryAction,
} from '../shared/components';
import { endOfDayMs, startOfDayMs } from '../shared/utils/product-time';
import {
  plannerOwnerQueryKeys,
  routineUpcomingQueryKeys,
  scheduleCalendarQueryKeys,
} from '../platform/server-state/query-keys';
import {
  PLANNER_OWNER_STALE_TIME_MS,
  ROUTINE_UPCOMING_STALE_TIME_MS,
  SCHEDULE_CALENDAR_STALE_TIME_MS,
} from '../platform/server-state/query-policy';
import { useTask } from '@memoflow/task-ui';
import { fetchRoutineUpcomingCached as fetchRoutineUpcomingCachedForHost } from '@memoflow/routine-ui/composables/routineUpcomingCache';
import { TaskOccurrenceQuickSurface } from '@memoflow/task-ui';
import { GOAL_SERVICE_KEY, ROUTINE_SERVICE_KEY, SCHEDULE_SERVICE_KEY } from './keys';
import { installPlatformRendererHost } from './platform-ui-host';

/** Build the Schedule renderer host from the composition-root capabilities. */
export function createScheduleUiHost(): ScheduleUiHost {
  return {
    ...installPlatformRendererHost(),
    SCHEDULE_SERVICE_KEY,
    GOAL_SERVICE_KEY,
    ROUTINE_SERVICE_KEY,
    scheduleCalendarQueryKeys,
    plannerOwnerQueryKeys,
    SCHEDULE_CALENDAR_STALE_TIME_MS,
    PLANNER_OWNER_STALE_TIME_MS,
    useTask,
    fetchRoutineUpcomingCached: (input) =>
      fetchRoutineUpcomingCachedForHost(input, {
        routineUpcomingQueryKeys,
        ROUTINE_UPCOMING_STALE_TIME_MS,
      }),
    startOfDayMs,
    endOfDayMs,
    components: {
      ProductSurfaceHeader,
      ResponsivePrimaryAction,
      ProductDialogShell,
      ProductDatePicker,
      ProductDateTimePicker,
      ProductEditorFrame,
      ProductInlineValidation,
      ProductPropertyChip,
      TaskOccurrenceQuickSurface,
    },
  };
}

/**
 * Provide the Schedule host into the renderer's Vue provide/inject tree (#1677
 * 决策 2). Returns the created host so callers/tests can provide the same
 * instance without re-installing a module-level singleton.
 */
export function installScheduleUiHost(app: App): ScheduleUiHost {
  const host = createScheduleUiHost();
  app.provide(SCHEDULE_UI_HOST_KEY, host);
  return host;
}

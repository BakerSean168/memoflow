import { ROUTINE_UI_HOST_KEY, type RoutineUiHost } from '@memoflow/routine-ui/host';
import type { App } from 'vue';
import AppEmptyState from '../components/shared/AppEmptyState.vue';
import ModuleHeader from '../components/shared/ModuleHeader.vue';
import { ROUTINE_SERVICE_KEY } from '../di/keys';
import { routineUpcomingQueryKeys } from '../platform/server-state/query-keys';
import { ROUTINE_UPCOMING_STALE_TIME_MS } from '../platform/server-state/query-policy';
import {
  CapsulePreviewFooter,
  CapsulePreviewHeader,
  CapsulePreviewShell,
  CapsulePreviewState,
  ProductAutoTextarea,
  ProductDatePicker,
  ProductEditorFrame,
  ProductInlineValidation,
  ProductPopoverSurface,
  ProductPropertyChip,
  ProductSingleSelectFilter,
  ProductTimePicker,
  ProductTimeZoneSelector,
} from '../shared/components';
import { useTransientFeedback } from '../shared/composables/useTransientFeedback';
import {
  endOfDayMs,
  formatProductHm,
  getProductTodayYmd,
  startOfDayMs,
} from '../shared/utils/product-time';
import { installPlatformRendererHost } from './platform-ui-host';

/** Build the Routine renderer host from the composition-root capabilities. */
export function createRoutineUiHost(): RoutineUiHost {
  return {
    ...installPlatformRendererHost(),
    ROUTINE_SERVICE_KEY,
    ROUTINE_UPCOMING_STALE_TIME_MS,
    endOfDayMs,
    formatProductHm,
    getProductTodayYmd,
    routineUpcomingQueryKeys,
    startOfDayMs,
    useTransientFeedback,
    components: {
      AppEmptyState,
      CapsulePreviewFooter,
      CapsulePreviewHeader,
      CapsulePreviewShell,
      CapsulePreviewState,
      ModuleHeader,
      ProductAutoTextarea,
      ProductDatePicker,
      ProductEditorFrame,
      ProductInlineValidation,
      ProductPopoverSurface,
      ProductPropertyChip,
      ProductSingleSelectFilter,
      ProductTimePicker,
      ProductTimeZoneSelector,
    },
  };
}

/**
 * Provide the Routine host into the renderer's Vue provide/inject tree (#1677
 * 决策 2). Returns the created host so callers/tests can provide the same
 * instance without re-installing a module-level singleton.
 */
export function installRoutineUiHost(app: App): RoutineUiHost {
  const host = createRoutineUiHost();
  app.provide(ROUTINE_UI_HOST_KEY, host);
  return host;
}

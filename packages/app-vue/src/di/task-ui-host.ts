import { TASK_UI_HOST_KEY, type TaskUiHost } from '@memoflow/task-ui/host';
import { DESKTOP_AUTH_API_KEY, GOAL_SERVICE_KEY, TASK_SERVICE_KEY } from './keys';
import {
  SERVER_STATE_IDENTITY_SCOPE_KEY,
  SERVER_STATE_RUNTIME_KEY,
  createTestServerStateRuntime,
  useServerStateRuntime,
} from '../platform/server-state';
import {
  canonicalizeTaskPlanListQuery,
  taskOccurrenceQueryKeys,
  taskPlanQueryKeys,
} from '../platform/server-state/query-keys';
import {
  TASK_OCCURRENCE_STALE_TIME_MS,
  TASK_TEMPLATE_STALE_TIME_MS,
} from '../platform/server-state/query-policy';
import { clearDialogDrafts, useDialogDraftStore } from '../layouts/shell/dialog-draft-store';
import { useTaskNativeSurfaceRegistration } from '../layouts/shell/useTaskNativeSurface';
import ActionableWrapper from '../components/shared/ActionableWrapper.vue';
import AppEmptyState from '../components/shared/AppEmptyState.vue';
import ModuleHeader from '../components/shared/ModuleHeader.vue';
import CapsulePreviewFooter from '../shared/components/CapsulePreviewFooter.vue';
import CapsulePreviewHeader from '../shared/components/CapsulePreviewHeader.vue';
import CapsulePreviewShell from '../shared/components/CapsulePreviewShell.vue';
import CapsulePreviewState from '../shared/components/CapsulePreviewState.vue';
import LabelCommandPanel from '../shared/components/LabelCommandPanel.vue';
import LabelFilterPopover from '../shared/components/LabelFilterPopover.vue';
import LabelPicker from '../shared/components/LabelPicker.vue';
import ProductAutoTextarea from '../shared/components/ProductAutoTextarea.vue';
import ProductDatePicker from '../shared/components/ProductDatePicker.vue';
import ProductDateTimePicker from '../shared/components/ProductDateTimePicker.vue';
import ProductDialogShell from '../shared/components/ProductDialogShell.vue';
import ProductEditorFrame from '../shared/components/ProductEditorFrame.vue';
import ProductEntityIdentity from '../shared/components/ProductEntityIdentity.vue';
import ProductInlineValidation from '../shared/components/ProductInlineValidation.vue';
import ProductMetadataRow from '../shared/components/ProductMetadataRow.vue';
import ProductMoreProperties from '../shared/components/ProductMoreProperties.vue';
import ProductPropertyChip from '../shared/components/ProductPropertyChip.vue';
import ProductSingleSelectFilter from '../shared/components/ProductSingleSelectFilter.vue';
import ProductSurfaceHeader from '../shared/components/ProductSurfaceHeader.vue';
import ResponsivePrimaryAction from '../shared/components/ResponsivePrimaryAction.vue';
import { GoalRecordComposerSurface } from '@memoflow/goal-ui';
import {
  getKeyResultCalculationLabel,
  getKeyResultRecordPromptLabel,
  KEY_RESULT_CALCULATION_PRESENTATION,
} from '@memoflow/goal-ui';
import type { App, InjectionKey } from 'vue';
import type { TaskUiGoalBindingPort } from '@memoflow/task-ui/host';
import { useLabelCatalog } from '../shared/composables/useLabelCatalog';
import { executeDesktopAuthenticatedResult } from '../shared/utils/execute-desktop-authenticated-result';
import { handleCalendarSelect } from '../shared/utils/handle-calendar-select';
import { normalizeSelectString } from '../shared/utils/normalize-select-string';
import {
  endOfDayMs,
  formatProductDate,
  formatProductYmd,
  getProductTodayYmd,
  isSameDayMs,
  isTodayMs,
  startOfDayMs,
} from '../shared/utils/product-time';
import { installPlatformRendererHost } from './platform-ui-host';

// Re-export the injection key so downstream test seams (e.g. task-ui,
// schedule-ui) can provide the Task host through this composition-root module
// instead of importing the task-ui package directly across a tier:ui
// boundary.
export { TASK_UI_HOST_KEY };

/**
 * Build the Task renderer host from the composition-root capabilities.
 *
 * 在组合根装配 Task 宿主能力。
 *
 * The goal-binding port (裁决二) wraps the real Goal service; task-ui consumes
 * only DTO-shaped reads through it and never imports goal-ui internals.
 */
export function createTaskUiHost(): TaskUiHost {
  return {
    ...installPlatformRendererHost(),
    TASK_SERVICE_KEY,
    // 裁决二: task-ui reads goals through its DTO-shaped binding port; the
    // renderer registers the full Goal service (GoalClientPort satisfies it).
    GOAL_SERVICE_KEY: GOAL_SERVICE_KEY as unknown as InjectionKey<TaskUiGoalBindingPort>,
    DESKTOP_AUTH_API_KEY,
    SERVER_STATE_RUNTIME_KEY,
    SERVER_STATE_IDENTITY_SCOPE_KEY,
    useServerStateRuntime,
    createTestServerStateRuntime,
    taskPlanQueryKeys,
    taskOccurrenceQueryKeys,
    canonicalizeTaskPlanListQuery,
    TASK_TEMPLATE_STALE_TIME_MS,
    TASK_OCCURRENCE_STALE_TIME_MS,
    executeDesktopAuthenticatedResult,
    useDialogDraftStore,
    clearDialogDrafts,
    useLabelCatalog,
    useTaskNativeSurfaceRegistration,
    normalizeSelectString,
    handleCalendarSelect,
    getProductTodayYmd,
    formatProductDate,
    formatProductYmd,
    startOfDayMs,
    endOfDayMs,
    isSameDayMs,
    isTodayMs,
    getKeyResultCalculationLabel,
    getKeyResultRecordPromptLabel,
    KEY_RESULT_CALCULATION_PRESENTATION,
    components: {
      ActionableWrapper,
      AppEmptyState,
      CapsulePreviewFooter,
      CapsulePreviewHeader,
      CapsulePreviewShell,
      CapsulePreviewState,
      GoalRecordComposerSurface,
      LabelCommandPanel,
      LabelFilterPopover,
      LabelPicker,
      ModuleHeader,
      ProductAutoTextarea,
      ProductDatePicker,
      ProductDateTimePicker,
      ProductDialogShell,
      ProductEditorFrame,
      ProductEntityIdentity,
      ProductInlineValidation,
      ProductMetadataRow,
      ProductMoreProperties,
      ProductPropertyChip,
      ProductSingleSelectFilter,
      ProductSurfaceHeader,
      ResponsivePrimaryAction,
    },
  } satisfies TaskUiHost;
}

/**
 * Provide the Task host into the renderer's Vue provide/inject tree (#1677
 * 决策 2). Returns the created host so callers/tests can provide the same
 * instance without re-installing a module-level singleton.
 */
export function installTaskUiHost(app: App): TaskUiHost {
  const host = createTaskUiHost();
  app.provide(TASK_UI_HOST_KEY, host);
  return host;
}

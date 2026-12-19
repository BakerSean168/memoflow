import { inject } from 'vue';
import type { App } from 'vue';
import { GOAL_UI_HOST_KEY, type GoalUiHost } from '@memoflow/goal-ui/host';

// Re-export the injection key so downstream test seams (e.g. ai-ui) can provide
// the Goal host through this composition-root module instead of importing the
// goal-ui package directly across a tier:ui boundary.
export { GOAL_UI_HOST_KEY };
import ActionableWrapper from '../components/shared/ActionableWrapper.vue';
import AppEmptyState from '../components/shared/AppEmptyState.vue';
import ModuleHeader from '../components/shared/ModuleHeader.vue';
import {
  AI_WORKFLOW_RUNTIME_KEY,
  DESKTOP_BRIDGE_KEY,
  REPOSITORY_SERVICE_KEY,
  GOAL_DRAFT_CHECKPOINT_KEY,
  GOAL_KNOWLEDGE_SERVICE_KEY,
  GOAL_SERVICE_KEY,
} from '../di/keys';
import {
  useKnowledgeNoteCollection,
  useReferenceableKnowledgeNotes,
} from '@memoflow/repository-ui';
import { goalHomeQueryKeys } from '../platform/server-state/query-keys';
import { GOAL_HOME_STALE_TIME_MS } from '../platform/server-state/query-policy';
import LabelFilterPopover from '../shared/components/LabelFilterPopover.vue';
import LabelPicker from '../shared/components/LabelPicker.vue';
import PaneScopedDialog from '../shared/components/PaneScopedDialog.vue';
import ProductAutoTextarea from '../shared/components/ProductAutoTextarea.vue';
import ProductDateTimePicker from '../shared/components/ProductDateTimePicker.vue';
import ProductDialogShell from '../shared/components/ProductDialogShell.vue';
import ProductEntityIdentity from '../shared/components/ProductEntityIdentity.vue';
import ProductMetadataRow from '../shared/components/ProductMetadataRow.vue';
import ProductMoreProperties from '../shared/components/ProductMoreProperties.vue';
import ProductPopoverSurface from '../shared/components/ProductPopoverSurface.vue';
import ProductPropertyChip from '../shared/components/ProductPropertyChip.vue';
import ProductSingleSelectFilter from '../shared/components/ProductSingleSelectFilter.vue';
import ProductSurfaceHeader from '../shared/components/ProductSurfaceHeader.vue';
import ProductTimeframePicker from '../shared/components/ProductTimeframePicker.vue';
import ResponsivePrimaryAction from '../shared/components/ResponsivePrimaryAction.vue';
import LabelCommandPanel from '../shared/components/LabelCommandPanel.vue';
import ProductInlineValidation from '../shared/components/ProductInlineValidation.vue';
import { useTransientFeedback } from '../shared/composables/useTransientFeedback';
import { subscribeWorkspaceEvents } from '../shared/services/workspace-event-subscription';
import {
  formatProductDate,
  formatProductPattern,
  formatProductRelative,
  formatProductYmd,
  getProductTodayYmd,
} from '../shared/utils/product-time';
import { installPlatformRendererHost } from './platform-ui-host';

/** Build the Goal renderer host from the composition-root capabilities. */
export function createGoalUiHost(): GoalUiHost {
  return {
    ...installPlatformRendererHost(),
    AI_WORKFLOW_RUNTIME_KEY,
    GOAL_DRAFT_CHECKPOINT_KEY,
    GOAL_HOME_STALE_TIME_MS,
    GOAL_KNOWLEDGE_SERVICE_KEY,
    GOAL_SERVICE_KEY,
    formatProductDate,
    formatProductPattern,
    formatProductRelative,
    formatProductYmd,
    getProductTodayYmd,
    goalHomeQueryKeys,
    subscribeWorkspaceEvents,
    useReferenceableKnowledgeNotes,
    useKnowledgeNoteCollection,
    useOpenLocalVaultNote: () => {
      if (!inject(DESKTOP_BRIDGE_KEY, null)) return undefined;
      const repository = inject(REPOSITORY_SERVICE_KEY, null);
      if (!repository) return undefined;
      return async (relativePath) =>
        (await repository.openLocalVaultInObsidian({ relativePath })).ok;
    },
    useTransientFeedback,
    components: {
      ActionableWrapper,
      AppEmptyState,
      LabelCommandPanel,
      LabelFilterPopover,
      LabelPicker,
      ModuleHeader,
      PaneScopedDialog,
      ProductAutoTextarea,
      ProductDateTimePicker,
      ProductDialogShell,
      ProductEntityIdentity,
      ProductInlineValidation,
      ProductMetadataRow,
      ProductMoreProperties,
      ProductPopoverSurface,
      ProductPropertyChip,
      ProductSingleSelectFilter,
      ProductSurfaceHeader,
      ProductTimeframePicker,
      ResponsivePrimaryAction,
    },
  };
}

/**
 * Provide the Goal host into the renderer's Vue provide/inject tree (#1677
 * 决策 2). Returns the created host so callers/tests can provide the same
 * instance without re-installing a module-level singleton.
 */
export function installGoalUiHost(app: App): GoalUiHost {
  const host = createGoalUiHost();
  app.provide(GOAL_UI_HOST_KEY, host);
  return host;
}

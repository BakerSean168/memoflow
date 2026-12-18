import { useGoalNativeSurface } from '@memoflow/goal-ui';
import { useKnowledgeContextNotes, useReferenceableKnowledgeNotes } from '@memoflow/repository-ui';
import { useRecentKnowledgeNotes } from '@memoflow/repository-ui';
import { useTask } from '@memoflow/task-ui';
import { useGoal } from '@memoflow/goal-ui';
import { AddProviderInstanceDialog } from '@memoflow/setting-ui/host';
import { bindAiUiHost, type AiUiHost } from '@memoflow/ai-ui/host';
import {
  resetWorkspaceEvents,
  subscribeWorkspaceEvents,
} from '../shared/services/workspace-event-subscription';
import { canLeaveBusinessSurface } from '../layouts/shell/surface-leave-protocol';
import {
  AI_AGENT_REGISTRY_KEY,
  AI_ASSISTANT_RUNTIME_KEY,
  AI_CLIENT_KEY,
  AI_CONFIGURATION_REVISION_KEY,
  AI_LOCAL_AGENT_KEY,
  AI_RUNTIME_USAGE_KEY,
  AI_WORKFLOW_RUNTIME_KEY,
  ASSISTANT_SURFACE_KEY,
  GOAL_SERVICE_KEY,
  REPOSITORY_SERVICE_KEY,
  TASK_SERVICE_KEY,
} from '../di/keys';
import { useTaskNativeSurface } from '../layouts/shell/useTaskNativeSurface';
import { useLabelCatalog } from '../shared/composables/useLabelCatalog';
import { semanticElevationClass } from '../shared/constants/semantic-elevation';
import { COMPOSER_TEXTAREA_MAX_PX } from '../layouts/shell/panel-geometry';
import { semanticToneStatusClass } from '../shared/constants/semantic-tone';
import { renderSafeMarkdown } from '../shared/utils/safe-markdown';
import { isPluginTabModule, useAppShellStore } from '../layouts/shell/useAppShellStore';
import { installPlatformRendererHost } from './platform-ui-host';

export function installAiUiHost(memoryClient?: import('@memoflow/ai-client').MemoryClient): void {
  // The AI surfaces take narrow `Pick` seams of the Goal/Task/Repository
  // clients (#1677). The host keys still carry the full services at runtime;
  // binding each key to the seam it exposes is a pure type-level alignment
  // (InjectionKey is contravariant in its value), with no wrapper.
  const goalServiceKey: AiUiHost['GOAL_SERVICE_KEY'] = GOAL_SERVICE_KEY;
  const taskServiceKey: AiUiHost['TASK_SERVICE_KEY'] = TASK_SERVICE_KEY;
  const repositoryServiceKey: AiUiHost['REPOSITORY_SERVICE_KEY'] = REPOSITORY_SERVICE_KEY;
  bindAiUiHost({
    ...installPlatformRendererHost(),
    // Desktop passes the IPC memory client; Web omits it and the memory
    // surfaces stay explicitly unsupported instead of faking availability.
    ...(memoryClient ? { memoryClient } : {}),
    AddProviderInstanceDialog,
    useGoalNativeSurface: (...args) => useGoalNativeSurface(...args),
    useKnowledgeContextNotes,
    useReferenceableKnowledgeNotes: (...args) => useReferenceableKnowledgeNotes(...args),
    useRecentKnowledgeNotes: (...args) => useRecentKnowledgeNotes(...args),
    useTask: (...args) => useTask(...args),
    useGoal: (...args) => useGoal(...args),
    AI_AGENT_REGISTRY_KEY,
    AI_ASSISTANT_RUNTIME_KEY,
    AI_CLIENT_KEY,
    AI_CONFIGURATION_REVISION_KEY,
    AI_LOCAL_AGENT_KEY,
    AI_RUNTIME_USAGE_KEY,
    AI_WORKFLOW_RUNTIME_KEY,
    ASSISTANT_SURFACE_KEY,
    COMPOSER_TEXTAREA_MAX_PX,
    GOAL_SERVICE_KEY: goalServiceKey,
    REPOSITORY_SERVICE_KEY: repositoryServiceKey,
    TASK_SERVICE_KEY: taskServiceKey,
    canLeaveBusinessSurface,
    renderSafeMarkdown,
    resetWorkspaceEvents,
    semanticElevationClass,
    semanticToneStatusClass,
    subscribeWorkspaceEvents,
    // AI's built-in business surface is a narrower port than the shell. A
    // plugin tab has no built-in object semantics; its selected entities use
    // the plugin capability bridge instead of pretending to be a core tab.
    useAppShellStore: () => {
      const shell = useAppShellStore();
      return {
        get rightPanelOpen() {
          return shell.rightPanelOpen;
        },
        get panelSurface() {
          return shell.panelSurface;
        },
        get activeTab() {
          const tab = shell.activeTab;
          if (!tab || isPluginTabModule(tab.module)) return null;
          return { ...tab, module: tab.module };
        },
        openTab: (input) => shell.openTab(input),
      };
    },
    useLabelCatalog,
    useTaskNativeSurface,
  });
}

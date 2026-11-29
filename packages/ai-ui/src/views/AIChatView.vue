<template>
  <div
    class="flex min-h-0 overflow-hidden bg-transparent"
    :class="composerOnly ? 'h-auto' : 'h-full'"
    data-testid="ai-chat-view"
  >
    <AIConversationSidebar
      v-if="!hideConversationSidebar && !composerOnly"
      :conversations="conversationList"
      :archive-page="archivePage"
      :archive-has-more="archiveHasMore"
      @rename="renameConversation"
      @regenerate-title="regenerateConversationTitle"
      :title-busy="titleBusy"
      @archive="archiveConversation"
      @restore="restoreConversation"
      @change-archive-page="changeArchivePage"
      :conversation-statuses="conversationStatuses"
      :recent-goals="recentGoalList"
      :recent-knowledge-notes="recentKnowledgeNoteList"
      :recent-knowledge-notes-email-verification-required="
        recentKnowledgeNotesEmailVerificationRequired
      "
      :recent-knowledge-notes-error-message-key="recentKnowledgeNotesErrorMessageKey"
      :active-conversation-id="chatConversationId"
      :loading="conversationListLoading"
      @new-conversation="startNewConversation()"
      @refresh="loadConversationList"
      @open-settings="openSettings"
      @select="selectConversation"
      @select-goal="openRecentGoal"
      @select-knowledge-note="openRecentKnowledgeNote"
      @delete="deleteConversation"
    />

    <div
      v-if="mobileSidebarOpen"
      class="fixed inset-0 z-50 md:hidden"
      data-testid="ai-mobile-sidebar-panel"
    >
      <button
        type="button"
        class="absolute inset-0 bg-background/80 backdrop-blur-sm"
        :aria-label="t('aiAssistant.chatPage.sidebar.close')"
        data-testid="ai-mobile-sidebar-backdrop"
        @click="closeMobileSidebar"
      />
      <div class="relative h-full w-[min(22rem,calc(100vw-3rem))] border-r bg-sidebar shadow-xl">
        <AIConversationSidebar
          variant="mobile"
          show-close
          :conversations="conversationList"
          :archive-page="archivePage"
          :archive-has-more="archiveHasMore"
          @rename="renameConversation"
          @regenerate-title="regenerateConversationTitle"
          :title-busy="titleBusy"
          @archive="archiveConversation"
          @restore="restoreConversation"
          @change-archive-page="changeArchivePage"
          :conversation-statuses="conversationStatuses"
          :recent-goals="recentGoalList"
          :recent-knowledge-notes="recentKnowledgeNoteList"
          :recent-knowledge-notes-email-verification-required="
            recentKnowledgeNotesEmailVerificationRequired
          "
          :recent-knowledge-notes-error-message-key="recentKnowledgeNotesErrorMessageKey"
          :active-conversation-id="chatConversationId"
          :loading="conversationListLoading"
          @new-conversation="startNewConversationFromMobile"
          @refresh="loadConversationList"
          @open-settings="openSettingsFromMobile"
          @close="closeMobileSidebar"
          @select="selectConversationFromMobile"
          @select-goal="openRecentGoalFromMobile"
          @select-knowledge-note="openRecentKnowledgeNoteFromMobile"
          @delete="deleteConversation"
        />
      </div>
    </div>

    <section
      class="@container/ai flex min-w-0 flex-1 flex-col overflow-hidden bg-[hsl(var(--surface-sunken))]"
    >
      <!--
        T3 Code ChatHeader at 0b42e2e2: a single breadcrumb line on the chat canvas.
        No product icon, no model badge, no divider — the title sits on the page.
      -->
      <header
        v-show="!composerOnly"
        class="flex h-9 shrink-0 items-center px-4 @md/ai:px-5"
        data-testid="ai-chat-header"
      >
        <div class="flex w-full items-center justify-between gap-3">
          <div class="flex min-w-0 items-center gap-2">
            <h1 class="min-w-0 truncate text-sm font-medium text-foreground">
              {{ currentConversationLabel }}
            </h1>
            <span
              v-if="toolMode !== 'chat'"
              data-testid="ai-active-intent"
              class="hidden shrink-0 rounded-full border border-border/60 bg-muted/35 px-2 py-0.5 text-[10px] font-medium text-muted-foreground @sm/ai:inline-flex"
            >
              {{ currentToolLabel }}
            </span>
          </div>
          <div class="flex items-center gap-2">
            <AIRuntimeUsageBadge :usage="lastRuntimeUsage" />
            <div class="flex items-center gap-1 md:hidden">
              <Button
                variant="ghost"
                size="icon"
                :aria-label="t('aiAssistant.chatPage.sidebar.open')"
                class="h-8 w-8"
                :title="t('aiAssistant.chatPage.sidebar.open')"
                data-testid="ai-mobile-sidebar-toggle"
                @click="openMobileSidebar"
              >
                <Menu class="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                :aria-label="t('aiAssistant.dialogs.chat.newConversation')"
                class="h-8 w-8"
                :title="t('aiAssistant.dialogs.chat.newConversation')"
                @click="startNewConversation()"
              >
                <Plus class="h-4 w-4" />
              </Button>
            </div>
          </div>
        </div>
      </header>

      <p v-if="historyIncomplete" role="status" class="px-4 text-xs text-muted-foreground">
        {{ t('aiAssistant.local.incompleteHistory') }}
      </p>
      <AIMessagePanel
        v-show="!composerOnly"
        ref="messagePanelRef"
        :timeline="chatTimeline"
        :show-workflow-surface="
          toolMode === 'goal-create' &&
          (goalSurfaceConflict || goalSurfaceReady || goalPlanningInterrupted)
        "
        :tool-mode="toolMode"
        :has-models="modelGroups.length > 0 || runtimeChoice.runtimeKind === 'local_agent'"
        :can-capture-knowledge="localAssistant.canSaveNote"
        @select-shortcut="handleWelcomeShortcut"
        @configure-ai="openAISettings"
        @create-goal="openGoalWithoutAI"
        @quick-task="openQuickTaskWithoutAI"
        @tool-decision="decideToolApproval"
        @native-response="respondNativeRequest"
        @ask-user-answer="answerAskUser"
        @ask-user-cancel="cancelAskUser"
      >
        <template #workflow-surface>
          <section
            v-if="goalPlanningInterrupted && !goalSurfaceConflict"
            class="flex flex-wrap gap-2"
            data-testid="ai-goal-interruption-actions"
          >
            <Button variant="outline" :disabled="!canRunGoalAgent" @click="startGoalAgentRun()">{{
              t('aiAssistant.businessSurface.retryPlanning')
            }}</Button>
            <Button
              variant="ghost"
              :disabled="goalRestartPending"
              @click="composerControlsRef?.openModelPicker()"
              >{{ t('aiAssistant.businessSurface.switchModel') }}</Button
            >
            <Button
              v-if="goalDraftPreserved"
              variant="ghost"
              :disabled="goalRestartPending"
              @click="focusPreservedGoal"
              >{{ t('aiAssistant.businessSurface.continueEditing') }}</Button
            >
          </section>
          <section
            v-if="goalSurfaceConflict"
            class="space-y-3 rounded-lg border p-3"
            data-testid="ai-goal-surface-conflict"
          >
            <p>
              {{
                t(
                  goalSurfaceControlLost
                    ? 'aiAssistant.businessSurface.controlLost'
                    : 'aiAssistant.businessSurface.conflict',
                )
              }}
            </p>
            <div class="flex flex-wrap gap-2">
              <Button
                :disabled="goalAgentResuming || goalSurfaceRecovering"
                @click="continueGoalSurfaceControl"
                >{{
                  t(
                    goalSurfaceControlLost
                      ? 'aiAssistant.businessSurface.controlRetry'
                      : 'aiAssistant.businessSurface.continue',
                  )
                }}</Button
              >
              <Button variant="outline" :disabled="goalAgentResuming" @click="cancelGoalAgentRun">{{
                t('aiAssistant.businessSurface.pause')
              }}</Button>
            </div>
          </section>
          <section
            v-else-if="goalSurfaceReady && goalAgentWaitingForApproval && !goalOwnerSubmitted"
            class="space-y-3 rounded-lg border p-3"
            data-testid="ai-goal-save-question"
          >
            <p>
              {{
                t(
                  goalManualHandoff
                    ? 'aiAssistant.businessSurface.handedOff'
                    : 'aiAssistant.businessSurface.saveQuestion',
                )
              }}
            </p>
            <div v-if="!goalManualHandoff" class="flex flex-wrap gap-2">
              <Button
                :disabled="goalAgentResuming"
                data-testid="ai-goal-save"
                @click="confirmGoalAgentRun()"
                >{{ t('aiAssistant.businessSurface.save') }}</Button
              >
              <Button
                variant="outline"
                :disabled="goalAgentResuming"
                data-testid="ai-goal-handoff"
                @click="handoffGoalNativeReview"
                >{{ t('aiAssistant.businessSurface.handoff') }}</Button
              >
              <Button variant="ghost" :disabled="goalAgentResuming" @click="cancelGoalAgentRun">{{
                t('common.cancel')
              }}</Button>
            </div>
          </section>
        </template>
        <template #workflow-context>
          <AIGoalWorkflowPanel
            :tool-mode="toolMode"
            :goal-clarification="goalClarification"
            :goal-workflow-run="goalWorkflowRun"
            :editable-goal="editableGoal"
            :editable-key-results="editableKeyResults"
            :editable-tasks="editableTasks"
            :editable-knowledge="editableKnowledge"
            :goal-owner-submitted="goalOwnerSubmitted"
            :busy="goalAgentResuming"
            :can-retry-execution="canRetryGoalAgentExecution"
            :can-accept-partial-execution="canAcceptGoalPartialExecution"
            :can-cancel-remaining-execution="canCancelRemainingGoalExecution"
            :knowledge-answer="knowledgeAnswer"
            :format-execution-outcome="formatExecutionOutcome"
            @open-native-review="openGoalNativeReview"
            @open-knowledge-citation="openKnowledgeCitation"
            @retry="retryGoalAgentExecution"
            @accept-partial="acceptPartialGoalExecution"
            @cancel-remaining="cancelRemainingGoalExecution"
          />
          <AITaskWorkflowPanel
            :tool-mode="toolMode"
            :task-workflow-run="taskWorkflowRun"
            :busy="taskAgentResuming"
            :owner-attempt-pending="taskOwnerAttemptPending"
            :owner-submitted="taskOwnerSubmitted"
            :can-retry-execution="canRetryTaskAgentExecution"
            :can-accept-partial-execution="canAcceptTaskPartialExecution"
            :can-cancel-remaining-execution="canCancelRemainingTaskExecution"
            @confirm="confirmTaskAgentRun"
            @cancel="cancelTaskAgentRun"
            @retry="retryTaskAgentExecution"
            @accept-partial="acceptPartialTaskExecution"
            @cancel-remaining="cancelRemainingTaskExecution"
            @open-native-review="openTaskNativeReview"
          />
          <AIKnowledgeCapturePanel
            :tool-mode="toolMode"
            :knowledge-capture-run="knowledgeCaptureRun"
            :busy="knowledgeCaptureResuming"
            :can-retry-execution="canRetryKnowledgeCaptureExecution"
            :can-cancel-remaining-execution="canCancelRemainingKnowledgeCaptureExecution"
            @cancel="cancelKnowledgeCaptureRun"
            @retry="retryKnowledgeCaptureExecution"
            @cancel-remaining="cancelRemainingKnowledgeCaptureExecution"
          />
        </template>
      </AIMessagePanel>

      <p
        v-if="localAssistant.executionFailureMessage.value"
        data-testid="ai-native-execution-status"
        role="status"
        class="min-w-0 truncate px-4 text-xs text-muted-foreground"
        :title="localAssistant.executionFailureMessage.value"
      >
        {{ localAssistant.executionFailureMessage.value }}
      </p>
      <Teleport
        v-if="composerHostAvailable"
        :to="shellComposerMount ?? 'body'"
        :disabled="!shellComposerMount"
      >
        <AIFooterComposer
          ref="composerRef"
          v-model="chatMessage"
          :loading="chatLoading || goalAgentLoading || goalAgentResuming"
          :can-send="canSendMessage"
          :attachments="composerAttachments"
          :context-entities="composerContextEntities"
          :recent-goals="referenceGoalList"
          :recent-tasks="referenceTaskList"
          :recent-knowledge-notes="referenceKnowledgeNoteList"
          :knowledge-loading="knowledgeContextLoading"
          :knowledge-error="knowledgeContextError"
          @knowledge-query="searchKnowledgeContext"
          :model-groups="modelGroups"
          :local-agent="runtimeChoice.runtimeKind === 'local_agent'"
          :selected-model-key="selectedModelKey"
          :density="composerDensity"
          @send="handleComposerSend"
          @stop="stopGenerating"
          @select-model="selectModel"
          @open-settings="openAISettings"
          @add-files="addComposerFiles"
          @remove-attachment="removeComposerAttachment"
          @toggle-context-entity="toggleExplicitContextEntity"
          @remove-context-entity="removeContextEntity"
        >
          <template #provider-options>
            <AIComposerControls
              ref="composerControlsRef"
              :agents="composerAgents"
              :selected-agent-id="selectedComposerAgent"
              :models="composerModels"
              :catalog="composerCatalog"
              :selected-model-key="composerModelKey"
              :native-model-options="currentNativeModelOptions"
              :permission-mode="permissionMode"
              :native="runtimeChoice.runtimeKind === 'local_agent'"
              :disabled="chatLoading"
              :loading="composerLoading"
              @refresh="refreshComposerCatalog"
              @select-model="selectComposerModel"
              @model-option="selectNativeModelOption"
              @permission="selectPermission"
              @settings="openAISettings"
            />
          </template>
        </AIFooterComposer>
      </Teleport>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { Menu, Plus } from '@lucide/vue';
import { Button, useConfirm } from '@memoflow/ui-vue-shadcn';
import AIConversationSidebar from '../components/AIConversationSidebar.vue';
import AIMessagePanel from '../components/AIMessagePanel.vue';
import AIComposerControls from '../components/AIComposerControls.vue';
import AIFooterComposer from '../components/AIFooterComposer.vue';
import AIGoalWorkflowPanel from '../components/AIGoalWorkflowPanel.vue';
import AITaskWorkflowPanel from '../components/AITaskWorkflowPanel.vue';
import AIKnowledgeCapturePanel from '../components/AIKnowledgeCapturePanel.vue';
import AIRuntimeUsageBadge from '../components/AIRuntimeUsageBadge.vue';
import { aiUiHost } from '../ai-ui-host';
import { SHELL_COMPOSER_DENSITY_KEY, SHELL_COMPOSER_MOUNT_KEY } from '../ai-ui-host';
import { type ComposerDensity } from '../ai-ui-host';
import { useAIChatView } from '../composables/useAIChatView';
import { resolveSurfaceTitle } from '../composables/surfaceContext';
import { inferWorkflowMode } from '../composables/workflowIntent';
import { PROMPT_LINK_MAX_PROMPT_LENGTH } from '../composables/promptLink';
import type { ConversationSummary, WorkflowMode } from '../composables/types';

const { t } = useI18n();
const route = useRoute();
const router = useRouter();

const props = withDefaults(
  defineProps<{
    hideConversationSidebar?: boolean;
    composerOnly?: boolean;
  }>(),
  { hideConversationSidebar: false, composerOnly: false },
);

const shellComposerMountRef = inject(SHELL_COMPOSER_MOUNT_KEY, null);
const shellComposerDensityRef = inject(SHELL_COMPOSER_DENSITY_KEY, null);
const shellComposerMount = computed(() => shellComposerMountRef?.value ?? null);
const shellStore = shellComposerMountRef ? aiUiHost.useAppShellStore() : null;
const composerDensity = computed<ComposerDensity>(
  () => shellComposerDensityRef?.value ?? 'comfortable',
);

/**
 * Issue #951: 壳层只在普通布局提供 composer 宿主；宿主不存在（专注布局）时
 * 对话不再渲染输入框——消息流/审批卡/执行状态都留在隐藏的对话页里，单发输入
 * 只会得到「输出后自动暂停」。独立挂载（composerOnly 或无人注入宿主键）仍
 * 内联渲染，供预览等场景使用。
 */
const composerHostAvailable = computed(
  () => props.composerOnly || !shellComposerMountRef || Boolean(shellComposerMount.value),
);

const messagePanelRef = ref<{ viewport?: HTMLElement | null } | null>(null);
const composerRef = ref<{
  composerTextarea?: HTMLElement | null;
} | null>(null);
const composerControlsRef = ref<{ openModelPicker: () => void } | null>(null);

/**
 * Issue #951: 退出专注后输入框重新出现，壳层请求它直接接管焦点。宿主由壳在
 * 同一帧挂载，因此请求先挂起，等宿主出现后的渲染完成再聚焦。
 */
const composerFocusPending = ref(false);
function requestComposerFocus() {
  composerFocusPending.value = true;
}
watch(
  [shellComposerMount, composerFocusPending],
  async ([host, pending]) => {
    if (!host || !pending) return;
    composerFocusPending.value = false;
    await nextTick();
    composerRef.value?.composerTextarea?.focus();
  },
  { flush: 'post' },
);

const {
  session,
  localAssistant,
  model,
  goalWorkflow,
  knowledgeQaWorkflow,
  taskWorkflow,
  knowledgeCaptureWorkflow,
  formatters,
  common,
} = useAIChatView({
  getComposerTextarea: () => composerRef.value?.composerTextarea ?? null,
  getActiveSurface: () => {
    if (
      !shellStore ||
      !shellStore.rightPanelOpen ||
      shellStore.panelSurface !== 'business' ||
      !shellStore.activeTab
    ) {
      return null;
    }
    const tab = shellStore.activeTab;
    return {
      module: tab.module,
      route: tab.route,
      title: resolveSurfaceTitle(tab, t),
    };
  },
});

const {
  runtimeChoice,
  historyIncomplete,
  respondNativeRequest,
  answerAskUser,
  cancelAskUser,
  chatMessage,
  chatLoading,
  chatConversationId,
  chatTimeline,
  conversationList,
  conversationStatuses,
  conversationListLoading,
  conversationProjectionLive,
  recentGoalList,
  recentKnowledgeNoteList,
  referenceGoalList,
  referenceTaskList,
  referenceKnowledgeNoteList,
  searchKnowledgeContext,
  knowledgeContextLoading,
  knowledgeContextError,
  recentKnowledgeNotesEmailVerificationRequired,
  recentKnowledgeNotesErrorMessageKey,
  messagesViewport,
  lastRuntimeUsage,
  composerAttachments,
  composerContextEntities,
  addComposerFiles,
  removeComposerAttachment,
  toggleExplicitContextEntity,
  removeContextEntity,
  selectConversation: selectConversationBase,
  openRecentGoal,
  openRecentKnowledgeNote,
  deleteConversation: deleteConversationBase,
  archiveConversation,
  renameConversation,
  regenerateConversationTitle,
  titleBusy,
  archiveConversations,
  restoreConversations,
  restoreConversation,
  archivePage,
  archiveHasMore,
  changeArchivePage,
  loadConversationList,
  startNewConversation: startNewConversationBase,
  prepareWorkflowTurn,
  handleSendChat: handleSendChatBase,
  stopGenerating: stopGeneratingBase,
  decideToolApproval,
} = session;

const {
  selectedModelKey,
  modelGroups,
  canSendMessage,
  selectModel,
  composerAgents,
  selectedComposerAgent,
  composerModels,
  composerModelKey,
  composerLoading,
  permissionMode,
  selectPermission,
  currentNativeModelOptions,
  selectNativeModelOption,
  composerCatalog,
  refreshComposerCatalog,
  selectComposerModel,
} = model;

const {
  goalClarification,
  goalWorkflowRun,
  goalOwnerSubmitted,
  goalAgentResuming,
  goalAgentLoading,
  goalSurfaceConflict,
  goalSurfaceReady,
  goalManualHandoff,
  goalSurfaceControlLost,
  goalSurfaceRecovering,
  goalRestartPending,
  goalDraftPreserved,
  goalPlanningInterrupted,
  canRunGoalAgent,
  focusPreservedGoal,
  continueGoalSurfaceControl,
  handoffGoalNativeReview,
  cancelGoalAgentRun,
  confirmGoalAgentRun,
  editableGoal,
  editableKeyResults,
  editableTasks,
  editableKnowledge,
  canRetryGoalAgentExecution,
  canAcceptGoalPartialExecution,
  canCancelRemainingGoalExecution,
  automatedGoalId,
  goalAgentWaitingForClarification,
  goalAgentWaitingForApproval,
  startGoalAgentRun,
  submitGoalClarificationResponse,
  submitGoalRevisionResponse,
  retryGoalAgentExecution,
  acceptPartialGoalExecution,
  cancelRemainingGoalExecution,
  openGoalNativeReview,
} = goalWorkflow;

const { knowledgeAnswer, askKnowledgeFromConversation, openKnowledgeCitation } =
  knowledgeQaWorkflow;

const {
  taskWorkflowRun,
  taskAgentResuming,
  taskOwnerAttemptPending,
  taskOwnerSubmitted,
  taskAgentWaitingForClarification,
  canRetryTaskAgentExecution,
  canAcceptTaskPartialExecution,
  canCancelRemainingTaskExecution,
  submitTaskClarificationResponse,
  openTaskNativeReview,
  setLinkedGoalId,
  startTaskAgentRun,
  cancelTaskAgentRun,
  confirmTaskAgentRun,
  retryTaskAgentExecution,
  acceptPartialTaskExecution,
  cancelRemainingTaskExecution,
} = taskWorkflow;

const {
  knowledgeCaptureRun,
  knowledgeCaptureResuming,
  knowledgeCaptureWaitingForClarification,
  canRetryKnowledgeCaptureExecution,
  canCancelRemainingKnowledgeCaptureExecution,
  submitKnowledgeClarificationResponse,
  startKnowledgeCaptureRun,
  cancelKnowledgeCaptureRun,
  retryKnowledgeCaptureExecution,
  cancelRemainingKnowledgeCaptureExecution,
} = knowledgeCaptureWorkflow;

const { formatExecutionOutcome } = formatters;
const { toolMode, currentConversationLabel, currentToolLabel, exitToolMode, openSettings } = common;

const mobileSidebarOpen = ref(false);
const lastOpenedGoalId = ref<string | null>(null);

watch(
  () => route.query.workflow,
  (workflow) => {
    if (workflow !== 'goal-create') return;
    void startNewConversation('goal-create');
    const query = { ...route.query };
    delete query.workflow;
    void router.replace({ path: route.path, query });
  },
  { immediate: true },
);

watch([goalWorkflowRun, automatedGoalId, toolMode], (_current, [previousRun]) => {
  if (
    toolMode.value !== 'goal-create' ||
    goalWorkflowRun.value?.status !== 'completed' ||
    // A restored completed run is history; only a live run transition opens business output.
    previousRun?.runId !== goalWorkflowRun.value.runId ||
    previousRun.status === 'completed' ||
    !automatedGoalId.value ||
    lastOpenedGoalId.value === automatedGoalId.value
  ) {
    return;
  }
  lastOpenedGoalId.value = automatedGoalId.value;
  try {
    shellStore?.openTab({
      module: 'goal',
      route: `/goals/${automatedGoalId.value}`,
      title: t('nav.capsule.goal'),
      intent: 'deeplink',
    });
  } catch {
    // Isolated component tests may not have a Pinia shell.
  }
  void router.push(`/goals/${automatedGoalId.value}`);
});

async function handleWelcomeShortcut(mode: WorkflowMode) {
  const prefillKey = {
    chat: 'aiAssistant.chatPage.shortcuts.chat.prefill',
    'goal-create': 'aiAssistant.chatPage.shortcuts.goalCreate.prefill',
    'task-create': 'aiAssistant.chatPage.shortcuts.taskCreate.prefill',
    'knowledge-capture': 'aiAssistant.chatPage.shortcuts.knowledgeGenerate.prefill',
    'knowledge-qa': 'aiAssistant.chatPage.shortcuts.knowledgeQa.prefill',
  }[mode];
  await startNewConversation('chat');
  if (prefillKey) chatMessage.value = t(prefillKey);
}

const workflowInProgress = computed(() => {
  const active =
    toolMode.value === 'goal-create'
      ? goalWorkflowRun.value
      : toolMode.value === 'task-create'
        ? taskWorkflowRun.value
        : toolMode.value === 'knowledge-capture'
          ? knowledgeCaptureRun.value
          : null;
  return Boolean(active && !['completed', 'failed', 'cancelled'].includes(active.status));
});

let composerWorkflowEpoch = 0;
function stopGenerating() {
  composerWorkflowEpoch++;
  if (toolMode.value === 'goal-create') void cancelGoalAgentRun();
  else stopGeneratingBase();
}

/**
 * T3 Code's user message actions include a copyable prompt link. MemoFlow has no
 * hosted thread link, so the link targets a fresh chat whose composer receives
 * the prompt from the `prompt` query parameter.
 */
watch(
  () => route.query.prompt,
  async (prompt) => {
    if (
      typeof prompt !== 'string' ||
      !prompt.trim() ||
      prompt.length > PROMPT_LINK_MAX_PROMPT_LENGTH
    ) {
      return;
    }
    await startNewConversation('chat');
    chatMessage.value = prompt;
    const query = { ...route.query };
    delete query.prompt;
    void router.replace({ path: route.path, query });
  },
  { immediate: true },
);

async function handleComposerSend() {
  if (chatLoading.value || goalAgentLoading.value || goalAgentResuming.value) return;
  // Hidden native models retain their historical identity, but cannot launch a
  // new inference turn, including through keyboard/programmatic submission.
  if (runtimeChoice.value.runtimeKind === 'local_agent' && !localAssistant.canSend.value) return;
  // Native execution stays native.
  if (runtimeChoice.value.runtimeKind === 'local_agent') {
    if (workflowInProgress.value) return;
    toolMode.value = 'chat';
    await handleSendChatBase();
    return;
  }
  const inferredMode = workflowInProgress.value
    ? toolMode.value
    : inferWorkflowMode(
        chatMessage.value,
        chatTimeline.value[chatTimeline.value.length - 1]?.content ?? '',
      );

  if (!workflowInProgress.value && inferredMode !== toolMode.value) {
    if (toolMode.value !== 'chat') await exitToolMode();
    toolMode.value = inferredMode;
  }

  if (goalAgentWaitingForClarification.value) {
    const prepared = await prepareWorkflowTurn();
    if (!prepared) return;
    const resumed = await submitGoalClarificationResponse(prepared.content);
    if (!resumed) toolMode.value = 'chat';
    return;
  }

  if (goalAgentWaitingForApproval.value) {
    const prepared = await prepareWorkflowTurn();
    if (!prepared) return;
    const resumed = await submitGoalRevisionResponse(prepared.content);
    if (!resumed) toolMode.value = 'chat';
    return;
  }

  if (taskAgentWaitingForClarification.value) {
    const prepared = await prepareWorkflowTurn();
    if (!prepared) return;
    const resumed = await submitTaskClarificationResponse(prepared.content);
    if (!resumed) toolMode.value = 'chat';
    return;
  }

  if (knowledgeCaptureWaitingForClarification.value) {
    const prepared = await prepareWorkflowTurn();
    if (!prepared) return;
    const resumed = await submitKnowledgeClarificationResponse(prepared.content);
    if (!resumed) toolMode.value = 'chat';
    return;
  }

  if (inferredMode === 'task-create') {
    const selectedGoal = composerContextEntities.value.find(
      (entity) => entity.entityType === 'goal',
    );
    setLinkedGoalId(selectedGoal?.id ?? null);
  }

  if (!workflowInProgress.value && inferredMode === 'goal-create') {
    const epoch = ++composerWorkflowEpoch;
    const workflowTurn = await prepareWorkflowTurn();
    if (!workflowTurn || epoch !== composerWorkflowEpoch) return;
    const started = await startGoalAgentRun(workflowTurn.content);
    if (started === false) toolMode.value = 'chat';
    return;
  }

  await handleSendChatBase();

  if (inferredMode === 'goal-create') await startGoalAgentRun();
  if (inferredMode === 'task-create') {
    const started = await startTaskAgentRun();
    if (!started) toolMode.value = 'chat';
  } else if (inferredMode === 'knowledge-capture') {
    const started = await startKnowledgeCaptureRun();
    if (!started) toolMode.value = 'chat';
  } else if (inferredMode === 'knowledge-qa') await askKnowledgeFromConversation();
}

function openMobileSidebar() {
  mobileSidebarOpen.value = true;
}
function closeMobileSidebar() {
  mobileSidebarOpen.value = false;
}

async function startNewConversation(mode: WorkflowMode | string = 'chat') {
  lastOpenedGoalId.value = null;
  await startNewConversationBase(mode);
}
async function startNewConversationFromMobile() {
  closeMobileSidebar();
  await startNewConversation();
}
async function selectConversation(item: ConversationSummary) {
  await selectConversationBase(item);
}
async function selectConversationFromMobile(item: ConversationSummary) {
  closeMobileSidebar();
  await selectConversation(item);
}
async function openRecentGoalFromMobile(goalId: string) {
  closeMobileSidebar();
  await openRecentGoal(goalId);
}
async function openRecentKnowledgeNoteFromMobile(resourceId: string) {
  closeMobileSidebar();
  await openRecentKnowledgeNote(resourceId);
}
function openSettingsFromMobile() {
  closeMobileSidebar();
  openSettings();
}
function openAISettings() {
  void router.push('/settings?tab=ai');
}
function openGoalWithoutAI() {
  void router.push('/goals?dialog=goal');
}
async function deleteConversation(id: string): Promise<void> {
  const confirmed = await useConfirm({
    title: t('shell.conversation.confirmDeleteTitle'),
    description: t('shell.conversation.confirmDelete'),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    variant: 'destructive',
  });
  if (!confirmed) return;
  void deleteConversationBase(id);
}
let bulkDeleteAlive = true;
onUnmounted(() => {
  bulkDeleteAlive = false;
});
async function deleteConversations(ids: string[]) {
  const confirmed = await useConfirm({
    title: t('shell.conversation.confirmDeleteSelectedTitle', {
      count: ids.length,
    }),
    description: t('shell.conversation.confirmDeleteSelected', {
      count: ids.length,
    }),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    variant: 'destructive',
  });
  if (!confirmed) return [];
  const results: { id: string; success: boolean }[] = [];
  for (const id of new Set(ids)) {
    if (!bulkDeleteAlive) break;
    // 批量删除的逐条成功/失败提示由侧栏汇总成一条浮层提示。
    results.push({ id, success: Boolean(await deleteConversationBase(id, true)) });
  }
  return results;
}
function openQuickTaskWithoutAI() {
  void router.push('/tasks?dialog=quick-task');
}
onMounted(() => {
  const viewport = messagePanelRef.value?.viewport;
  if (viewport) messagesViewport.value = viewport;
});

defineExpose({
  conversationList,
  conversationStatuses,
  conversationListLoading,
  conversationProjectionLive,
  chatConversationId,
  selectConversation,
  deleteConversation,
  deleteConversations,
  archiveConversation,
  renameConversation,
  regenerateConversationTitle,
  titleBusy,
  archiveConversations,
  restoreConversations,
  restoreConversation,
  archivePage,
  archiveHasMore,
  changeArchivePage,
  startNewConversation,
  loadConversationList,
  requestComposerFocus,
});
</script>

<template>
  <p v-if="!aiControlsAvailable" role="status">Web AI 不可用，请使用桌面端 BYOA。</p>
  <template v-else>
    <component
      :is="aiUiHost.AddProviderInstanceDialog"
      v-if="addProviderOpen && existingProviderSlugs"
      :existing-slugs="existingProviderSlugs"
      @close="addProviderOpen = false"
    />
    <Dialog
      v-if="handoffPrompt"
      :open="true"
      @update:open="
        (open) => {
          if (!open) finishHandoff(null);
        }
      "
    >
      <DialogContent class="max-w-xl">
        <DialogTitle>{{
          t('aiAssistant.composer.handoffTitle', { target: handoffPrompt.target })
        }}</DialogTitle>
        <DialogDescription>{{
          t('aiAssistant.composer.handoffHelp', { limit: HANDOFF_SELECTION_LIMIT })
        }}</DialogDescription>
        <div class="max-h-80 space-y-2 overflow-auto">
          <label
            v-for="message in handoffPrompt.messages"
            :key="message.id"
            class="flex items-start gap-3 rounded-md border p-3 text-sm"
          >
            <Checkbox
              :model-value="handoffIds.includes(message.id)"
              @update:model-value="toggleHandoff(message.id, $event === true)"
              :disabled="
                handoffIds.length >= HANDOFF_SELECTION_LIMIT && !handoffIds.includes(message.id)
              "
            />
            <span class="min-w-0 whitespace-pre-wrap break-words"
              ><strong
                >{{
                  message.role === 'user' ? t('aiAssistant.composer.handoffYou') : 'Agent'
                }}: </strong
              >{{ message.content }}</span
            >
          </label>
        </div>
        <div class="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" @click="finishHandoff(null)">{{
            t('aiAssistant.composer.handoffCancel')
          }}</Button>
          <Button v-if="handoffIds.length" variant="ghost" @click="finishHandoff([])">{{
            t('aiAssistant.composer.handoffSkip')
          }}</Button>
          <Button @click="finishHandoff(handoffIds)">{{
            handoffIds.length
              ? t('aiAssistant.composer.handoffShare', { count: handoffIds.length })
              : t('aiAssistant.composer.handoffSkip')
          }}</Button>
        </div>
      </DialogContent>
    </Dialog>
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
        class="@container/ai relative flex min-w-0 flex-1 flex-col overflow-hidden bg-[hsl(var(--surface-sunken))]"
      >
        <!--
        T3 Code ChatHeader at 0b42e2e2: a single breadcrumb line on the chat canvas.
        No product icon, no model badge, no divider — the title sits on the page.
      -->
        <header
          v-show="!composerOnly"
          class="flex h-9 shrink-0 items-center border-b border-[hsl(var(--border-subtle))] px-2"
          data-testid="ai-chat-header"
        >
          <div class="grid w-full grid-cols-[1fr_minmax(0,1fr)_1fr] items-center gap-2">
            <div class="flex min-w-0 items-center gap-2">
              <slot name="header-start" />

              <span
                v-if="toolMode !== 'chat'"
                data-testid="ai-active-intent"
                class="hidden shrink-0 rounded-full border border-border/60 bg-muted/35 px-2 py-0.5 text-[10px] font-medium text-muted-foreground @sm/ai:inline-flex"
              >
                {{ currentToolLabel }}
              </span>
            </div>
            <h1
              class="min-w-0 truncate text-center text-sm font-medium text-foreground"
              data-testid="chat-conversation-heading"
            >
              {{ conversationHeading }}
            </h1>
            <div class="flex min-w-0 items-center justify-end gap-2">
              <AIRuntimeUsageBadge :usage="lastRuntimeUsage" />
              <div v-if="!hideConversationSidebar" class="flex items-center gap-1 md:hidden">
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

        <div
          v-if="handoffReceipt && !composerOnly"
          data-testid="handoff-receipt"
          role="status"
          class="flex items-center gap-2 px-4 text-xs text-muted-foreground"
        >
          <span
            >{{
              t(
                handoffReceipt.included
                  ? 'aiAssistant.composer.handoffCounts'
                  : 'aiAssistant.composer.handoffSelected',
                {
                  selected: handoffReceipt.selected,
                  included: handoffReceipt.included,
                  omitted: handoffReceipt.selected - handoffReceipt.included,
                },
              )
            }}
            {{ t('aiAssistant.composer.receipt.' + handoffReceipt.state) }}</span
          >
          <Button
            v-if="['pending', 'retry', 'deferred'].includes(handoffReceipt.state)"
            size="sm"
            variant="ghost"
            :disabled="chatLoading"
            data-testid="revoke-handoff"
            @click="revokeHandoff"
            >{{ t('aiAssistant.composer.revokeHandoff') }}</Button
          >
        </div>
        <div
          v-if="observedActiveRun"
          role="status"
          class="flex items-center gap-2 px-4 text-xs text-muted-foreground"
        >
          {{ t('aiAssistant.local.observedActiveRun') }}
          <Button variant="ghost" size="sm" @click="refreshObservedHistory">{{
            t('aiAssistant.local.refreshObservedHistory')
          }}</Button>
        </div>
        <p v-else-if="historyIncomplete" role="status" class="px-4 text-xs text-muted-foreground">
          {{ t('aiAssistant.local.incompleteHistory') }}
        </p>
        <div v-show="!composerOnly" class="relative flex min-h-0 flex-1 flex-col">
          <AIMessagePanel
            ref="messagePanelRef"
            :timeline="chatTimeline"
            :conversation-id="chatConversationId"
            :content-inset-end-adjustment="composerInsetEnd"
            :pending-user-input-target="pendingUserInputTarget"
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
                <Button
                  variant="outline"
                  :disabled="!canRunGoalAgent"
                  @click="startGoalAgentRun()"
                  >{{ t('aiAssistant.businessSurface.retryPlanning') }}</Button
                >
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
                  <Button
                    variant="outline"
                    :disabled="goalAgentResuming"
                    @click="cancelGoalAgentRun"
                    >{{ t('aiAssistant.businessSurface.pause') }}</Button
                  >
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
                  <Button
                    variant="ghost"
                    :disabled="goalAgentResuming"
                    @click="cancelGoalAgentRun"
                    >{{ t('common.cancel') }}</Button
                  >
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
                :owner-draft-tools="localAssistant.ownerDraftTools.value"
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

          <!-- T3 Code ScrollToEnd: shows only after the reader leaves the live end. -->
          <div
            v-if="!timelineFollowing && chatTimeline.length"
            :style="{ bottom: `${composerInsetEnd + 12}px` }"
            class="pointer-events-none absolute inset-x-0 z-20 flex justify-center px-4"
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              class="pointer-events-auto rounded-full bg-[hsl(var(--surface-raised)/0.92)] shadow-md backdrop-blur"
              data-testid="ai-scroll-to-end"
              @click="scrollToEndFromButton"
            >
              <ChevronDown class="size-3.5" aria-hidden="true" />
              {{ t('aiAssistant.chatPage.scrollToEnd') }}
              <span
                v-if="unseenTimelineCount > 0"
                class="text-muted-foreground"
                data-testid="ai-scroll-to-end-summary"
              >
                <span aria-hidden="true">· </span>
                {{
                  t('aiAssistant.chatPage.scrollToEndNew', {
                    count: unseenTimelineCount,
                  })
                }}
              </span>
            </Button>
          </div>
        </div>

        <p
          v-if="localAssistant.executionFailureMessage.value"
          data-testid="ai-native-execution-status"
          role="status"
          class="min-w-0 truncate px-4 text-xs text-muted-foreground"
          :title="localAssistant.executionFailureMessage.value"
        >
          {{ localAssistant.executionFailureMessage.value }}
        </p>
        <!--
        T3 Code floating composer: the chat column owns its input and the surface
        rises over the bottom of the timeline. The timeline reserves the measured
        height (contentInsetEndAdjustment) so the last message never hides under it.
        `global-composer` stays the geometry probe e2e has always used.
      -->
        <div
          v-if="composerHostVisible"
          ref="composerDockRef"
          data-testid="global-composer"
          class="pointer-events-none z-20"
          :class="composerOnly ? 'relative w-full' : 'absolute inset-x-0 bottom-0 pt-1.5 sm:pt-2'"
        >
          <div
            ref="pendingUserInputTarget"
            data-testid="ai-composer-banner-stack"
            class="pointer-events-auto mx-auto max-w-3xl space-y-2 px-3"
          />
          <div
            v-if="queuedTurn?.item.value || queuedTurn?.canQueue.value"
            class="pointer-events-auto mx-auto flex max-w-3xl flex-col gap-1 px-3 py-1 text-xs"
            data-testid="queued-turn"
          >
            <span v-if="queuedTurn.enqueueBlocked.value" role="status">
              {{ t('aiAssistant.composer.queueBlocked') }}
            </span>
            <template v-if="queuedTurn.item.value">
              <span role="status" class="text-muted-foreground">
                {{
                  t(
                    queuedTurn.item.value.turn
                      ? 'aiAssistant.composer.queueActive'
                      : 'aiAssistant.composer.queueHeld',
                  )
                }}
                · {{ queuedTurn.entries.value.length }} / {{ queuedTurn.capacity }}
                <small v-if="!queuedTurn.item.value.token">{{
                  t('aiAssistant.composer.queueWindowOnly')
                }}</small>
              </span>
              <ol class="max-h-36 overflow-y-auto">
                <li
                  v-for="(entry, index) in queuedTurn.entries.value"
                  :key="entry.id"
                  class="flex items-center gap-1"
                >
                  <span class="min-w-0 flex-1 truncate" :title="entry.text">{{ entry.text }}</span>
                  <template v-if="queuedTurn.entries.value.length > 1">
                    <Button
                      size="sm"
                      variant="ghost"
                      :disabled="index === 0"
                      :aria-label="t('menu.moveUp')"
                      @click="queuedTurn.move(entry.id, -1)"
                      >↑</Button
                    >
                    <Button
                      size="sm"
                      variant="ghost"
                      :disabled="index === queuedTurn.entries.value.length - 1"
                      :aria-label="t('menu.moveDown')"
                      @click="queuedTurn.move(entry.id, 1)"
                      >↓</Button
                    >
                  </template>
                  <Button
                    size="sm"
                    variant="ghost"
                    :disabled="
                      !!chatMessage ||
                      composerAttachments.length > 0 ||
                      composerContextEntities.length > 0
                    "
                    @click="void queuedTurn.edit(entry.id).then(requestComposerFocus)"
                    >{{ t('aiAssistant.composer.queueEdit') }}</Button
                  >
                  <Button size="sm" variant="ghost" @click="queuedTurn.removeEntry(entry.id)">{{
                    t('aiAssistant.composer.queueRemove')
                  }}</Button>
                </li>
              </ol>
            </template>
            <Button
              v-if="queuedTurn.canQueue.value"
              class="ml-auto"
              size="sm"
              variant="outline"
              data-testid="queue-add"
              :title="t('aiAssistant.composer.queueLocalHint')"
              @click="queuedTurn.enqueue"
            >
              {{ t('aiAssistant.composer.queueAdd') }}
            </Button>
          </div>
          <AIFooterComposer
            ref="composerRef"
            class="pointer-events-auto"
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
                :can-add-provider="Boolean(existingProviderSlugs)"
                @add-provider="addProviderOpen = true"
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
                :has-conversation-history="canCarryHistory"
                @switch-with-history="switchWithHistory"
                @select-model="selectComposerModel"
                @model-option="selectNativeModelOption"
                @permission="selectPermission"
                @settings="openAISettings"
              />
            </template>
          </AIFooterComposer>
        </div>
      </section>
    </div>
  </template>
</template>

<script setup lang="ts">
import { inject as injectAIAvailability } from 'vue';
const aiControlsAvailable = injectAIAvailability('memoflow.aiControlsAvailable', true);
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { ChevronDown, Menu, Plus } from '@lucide/vue';
import { HANDOFF_SELECTION_LIMIT } from '@memoflow/ai-contracts';
import {
  Dialog,
  Checkbox,
  DialogContent,
  DialogTitle,
  DialogDescription,
  Button,
  useConfirm,
} from '@memoflow/ui-vue-shadcn';
import AIConversationSidebar from '../components/AIConversationSidebar.vue';
import AIMessagePanel from '../components/AIMessagePanel.vue';
import AIComposerControls from '../components/AIComposerControls.vue';
import AIFooterComposer from '../components/AIFooterComposer.vue';
import AIGoalWorkflowPanel from '../components/AIGoalWorkflowPanel.vue';
import AITaskWorkflowPanel from '../components/AITaskWorkflowPanel.vue';
import AIKnowledgeCapturePanel from '../components/AIKnowledgeCapturePanel.vue';
import AIRuntimeUsageBadge from '../components/AIRuntimeUsageBadge.vue';
import { aiUiHost } from '../ai-ui-host';
import { hasVisibleHandoff } from '../composables/visibleHandoff';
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
    /**
     * The chat column is on screen. Focus layout hides the whole column
     * (Issue #951), so the composer must not render an input whose turns have
     * nowhere to land.
     */
    composerVisible?: boolean;
  }>(),
  {
    hideConversationSidebar: false,
    composerOnly: false,
    composerVisible: true,
  },
);

const shellStore = aiUiHost.useAppShellStore();

/**
 * Issue #951: the chat page owns the composer now. Focus layout hides the chat
 * column, so the input disappears with it; the conversation, its stream and its
 * draft stay in the still-mounted view and the input comes back on exit.
 * `composerOnly` keeps the standalone inline preview usable.
 */
const composerHostVisible = computed(() => props.composerOnly || props.composerVisible);

const messagePanelRef = ref<{ viewport?: HTMLElement | null } | null>(null);
const composerRef = ref<{
  composerTextarea?: HTMLElement | null;
} | null>(null);
const composerControlsRef = ref<{ openModelPicker: () => void } | null>(null);
const pendingUserInputTarget = ref<HTMLElement | null>(null);
const composerDockRef = ref<HTMLElement | null>(null);

/**
 * The floating composer covers the bottom of the timeline; publish its measured
 * height so the timeline can reserve exactly that much end space. ResizeObserver
 * reports the post-layout size and the value only changes on whole pixels, so a
 * growing composer never makes the scroll anchoring jitter.
 */
const composerInsetEnd = ref(0);
let composerResizeObserver: ResizeObserver | null = null;

function measureComposerInset() {
  const dock = composerDockRef.value;
  if (!dock) {
    composerInsetEnd.value = 0;
    return;
  }
  const next = Math.ceil(dock.getBoundingClientRect().height);
  if (next > 0 && next !== composerInsetEnd.value) composerInsetEnd.value = next;
}

watch(
  composerDockRef,
  (dock) => {
    composerResizeObserver?.disconnect();
    composerResizeObserver = null;
    if (!dock || typeof ResizeObserver === 'undefined') {
      measureComposerInset();
      return;
    }
    composerResizeObserver = new ResizeObserver(measureComposerInset);
    composerResizeObserver.observe(dock);
    measureComposerInset();
  },
  { flush: 'post' },
);

onUnmounted(() => {
  composerResizeObserver?.disconnect();
  composerResizeObserver = null;
});

/**
 * Issue #951: leaving focus remounts the input; the shell asks it to take focus
 * so typing works immediately. The request can arrive before the composer is
 * visible again, so it stays pending until the dock exists.
 */
const composerFocusPending = ref(false);
function requestComposerFocus() {
  composerFocusPending.value = true;
}
watch(
  [composerHostVisible, composerFocusPending],
  async ([visible, pending]) => {
    if (!visible || !pending) return;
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
  handoffReceipt,
  revokeHandoff,
  historyIncomplete,
  observedActiveRun,
  refreshObservedHistory,
  respondNativeRequest,
  answerAskUser,
  cancelAskUser,
  chatMessage,
  queuedTurn,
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
  archiveSearch,
  changeArchivePage,
  loadConversationList,
  startNewConversation: startNewConversationBase,
  prepareWorkflowTurn,
  handleSendChat: handleSendChatBase,
  stopGenerating: stopGeneratingBase,
  decideToolApproval,
  timelineFollowing,
  unseenTimelineCount,
  scrollMessagesToBottom,
} = session;

const {
  selectedModelKey,
  modelGroups,
  canSendMessage,
  selectModel,
  composerAgents,
  existingProviderSlugs,
  selectedComposerAgent,
  composerModels,
  composerModelKey,
  handoffPrompt,
  finishHandoff,
  composerLoading,
  permissionMode,
  selectPermission,
  currentNativeModelOptions,
  selectNativeModelOption,
  composerCatalog,
  refreshComposerCatalog,
  selectComposerModel,
  switchWithHistory,
} = model;
const addProviderOpen = ref(false);
watch(
  existingProviderSlugs,
  (slugs) => {
    if (!slugs) addProviderOpen.value = false;
  },
  { flush: 'sync' },
);
const canCarryHistory = computed(() =>
  Boolean(
    chatConversationId.value && hasVisibleHandoff(chatTimeline.value, historyIncomplete.value),
  ),
);
const handoffIds = ref<string[]>([]);
function toggleHandoff(id: string, checked: boolean) {
  if (!checked) handoffIds.value = handoffIds.value.filter((value) => value !== id);
  else if (handoffIds.value.length < HANDOFF_SELECTION_LIMIT && !handoffIds.value.includes(id))
    handoffIds.value.push(id);
}
watch(
  handoffPrompt,
  (prompt) => {
    handoffIds.value = prompt?.recommendedIds.slice() ?? [];
  },
  { flush: 'sync' },
);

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
const { toolMode, conversationHeading, currentToolLabel, exitToolMode, openSettings } = common;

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
    shellStore.openTab({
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
  if (
    observedActiveRun?.value ||
    chatLoading.value ||
    goalAgentLoading.value ||
    goalAgentResuming.value
  )
    return;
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
    results.push({
      id,
      success: Boolean(await deleteConversationBase(id, true)),
    });
  }
  return results;
}
function openQuickTaskWithoutAI() {
  void router.push('/tasks?dialog=quick-task');
}
function scrollToEndFromButton() {
  scrollMessagesToBottom({ force: true });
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
  archiveSearch,
  changeArchivePage,
  startNewConversation,
  loadConversationList,
  requestComposerFocus,
});
</script>

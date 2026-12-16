<template>
  <div
    ref="viewport"
    class="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-stable bg-[hsl(var(--surface-sunken))] px-4 py-5 @md/ai:px-6 @xl/ai:px-10"
    data-testid="ai-message-panel"
    :data-thread-find-highlights="findOpen ? '' : undefined"
  >
    <form
      v-if="findOpen"
      data-thread-find-bar
      class="sticky top-3 z-40 mb-3 ml-auto flex h-9 w-full max-w-sm items-center gap-1 rounded-lg border bg-popover px-1 shadow-sm transition-opacity duration-150 motion-reduce:transition-none"
      :aria-label="t('aiAssistant.chatPage.find.placeholder')"
      @contextmenu.stop
      role="search"
      @submit.prevent="stepFind(1)"
    >
      <Input
        ref="findInput"
        v-model="findQuery"
        :aria-label="t('aiAssistant.chatPage.find.placeholder')"
        :placeholder="t('aiAssistant.chatPage.find.placeholder')"
        class="h-8 min-w-0 flex-1 border-none bg-transparent text-sm shadow-none outline-none"
        data-testid="ai-thread-find-input"
        type="search"
        :maxlength="200"
        :spellcheck="false"
        autocomplete="off"
        @keydown="onFindInputKeydown"
      />
      <span aria-live="polite" class="sr-only">{{ findAnnouncement?.text }}</span>
      <span v-if="searchingOlder" role="status" :title="t('aiAssistant.chatPage.find.searching')">
        <LoaderCircle class="size-4 animate-spin" aria-hidden="true" />
        <span class="sr-only">{{ t('aiAssistant.chatPage.find.searching') }}</span>
      </span>
      <Button
        v-else-if="olderFailed"
        data-testid="ai-thread-find-retry"
        type="button"
        variant="ghost"
        size="icon-xs"
        class="text-destructive"
        :aria-label="t('aiAssistant.chatPage.find.retry')"
        :title="t('aiAssistant.chatPage.find.retry')"
        @click="retry"
        ><RefreshCw aria-hidden="true"
      /></Button>
      <span
        aria-hidden="true"
        class="min-w-10 text-center text-xs tabular-nums text-muted-foreground"
        :class="{ 'text-destructive': findLabel && !findTotal && !searchingOlder }"
        data-testid="ai-thread-find-count"
        >{{ findLabel }}</span
      >
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        :aria-label="t('aiAssistant.chatPage.find.previous')"
        :disabled="!findTotal"
        @click="stepFind(-1)"
        ><ChevronUp aria-hidden="true"
      /></Button>
      <Button
        type="submit"
        variant="ghost"
        size="icon-xs"
        :aria-label="t('aiAssistant.chatPage.find.next')"
        :disabled="!findTotal"
        ><ChevronDown aria-hidden="true"
      /></Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        :aria-label="t('aiAssistant.chatPage.find.close')"
        @click="closeFind"
        ><X aria-hidden="true"
      /></Button>
    </form>
    <div
      class="mx-auto flex w-full max-w-[52rem] flex-col gap-6"
      role="log"
      aria-live="polite"
      aria-relevant="additions text"
    >
      <!-- Message timeline: one addressable row per timeline event -->
      <template v-if="timeline.length">
        <div class="flex w-full min-w-0 flex-col">
          <template v-for="row in timelineRows" :key="row.id">
            <div
              v-if="olderProjection && row === timelineProjection.rows[0]"
              class="my-4 border-t pt-2 text-center text-xs text-muted-foreground"
            >
              {{ t('aiAssistant.chatPage.find.recent') }}
            </div>
            <article
              v-if="isUserRow(row)"
              :data-scroll-row="row.id"
              :data-row-kind="row.kind"
              class="@container group/message mt-6 flex w-full min-w-0 flex-col items-end gap-1 first:mt-0"
              :class="row.groupedWithNext ? '-mb-3' : ''"
            >
              <!-- T3 Code renders user media above the bubble as its own shape. -->
              <div
                v-if="rowImageAttachments(userRowItem(row)).length"
                class="flex max-w-4/5 min-w-0 justify-end"
                data-testid="ai-message-images"
              >
                <div
                  class="grid gap-1"
                  :class="
                    rowImageAttachments(userRowItem(row)).length === 1
                      ? 'w-fit max-w-full grid-cols-1'
                      : 'w-80 max-w-full grid-cols-2'
                  "
                >
                  <div
                    v-for="(attachment, attachmentIndex) in rowImageAttachments(userRowItem(row))"
                    :key="`${row.id}:image:${attachmentIndex}`"
                    class="overflow-hidden rounded-2xl border border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised))]"
                  >
                    <img
                      :src="attachment.previewDataUrl"
                      :alt="attachment.filename || ''"
                      class="block transform-gpu object-contain"
                      :class="
                        rowImageAttachments(userRowItem(row)).length === 1
                          ? 'h-48 w-auto max-w-full min-w-24'
                          : 'aspect-[4/3] size-full object-cover'
                      "
                      loading="lazy"
                      decoding="async"
                      data-testid="ai-message-image"
                    />
                  </div>
                </div>
              </div>
              <div
                v-if="
                  userRowItem(row).content.trim() || rowFileAttachments(userRowItem(row)).length
                "
                class="relative max-w-4/5 min-w-0 rounded-2xl bg-[hsl(var(--surface-raised))] px-3 py-2 text-[13.5px] leading-6 text-foreground"
                :class="[
                  aiUiHost.semanticElevationClass('raised'),
                  row.groupedWithPrevious ? 'rounded-tr-md' : '',
                  row.groupedWithNext ? 'rounded-br-md' : '',
                ]"
              >
                <h3 class="sr-only select-none">{{ t('aiAssistant.dialogs.chat.you') }}</h3>
                <div
                  v-if="rowFileAttachments(userRowItem(row)).length"
                  class="mb-2 flex flex-wrap gap-1.5"
                >
                  <span
                    v-for="(attachment, attachmentIndex) in rowFileAttachments(userRowItem(row))"
                    :key="`${row.id}:attachment:${attachmentIndex}`"
                    class="inline-flex max-w-full items-center gap-1.5 rounded-md bg-[hsl(var(--surface-overlay)/0.72)] px-2 py-1 text-[11px] leading-5 text-[hsl(var(--foreground-muted))] sm:max-w-[15rem]"
                    data-testid="ai-message-attachment"
                  >
                    <ImageIcon
                      v-if="attachment.mediaType.startsWith('image/')"
                      class="h-3.5 w-3.5 shrink-0"
                    />
                    <Paperclip v-else class="h-3.5 w-3.5 shrink-0" />
                    <span class="min-w-0 truncate">{{
                      attachment.filename || attachment.mediaType
                    }}</span>
                  </span>
                </div>
                <AIUserMessageContent
                  v-if="userRowItem(row).content.trim()"
                  :content="userRowItem(row).content"
                  :find-active="findOpen && !!findQuery.trim()"
                />
                <!-- T3 Code floats user actions beside grouped bubbles on wide, fine-pointer lanes. -->
                <div
                  v-if="row.groupedWithNext"
                  class="absolute end-full top-1/2 me-2 hidden w-max max-w-[calc(20cqw-0.5rem)] -translate-y-1/2 items-center opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/message:opacity-100 @min-[37rem]:pointer-fine:flex"
                  data-testid="ai-user-message-meta-float"
                >
                  <AIUserMessageActions
                    :content="userRowItem(row).content"
                    :created-at="userRowItem(row).createdAt"
                  />
                </div>
              </div>
              <!-- T3 Code: timestamp, copy and copy prompt link share one hover-revealed row. -->
              <div
                v-if="userRowItem(row).createdAt !== undefined || userRowItem(row).content.trim()"
                class="flex max-w-4/5 flex-wrap items-center justify-end pe-1 opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/message:opacity-100"
                :class="row.groupedWithNext ? '@min-[37rem]:pointer-fine:hidden' : ''"
                data-testid="ai-user-message-meta"
              >
                <AIUserMessageActions
                  :content="userRowItem(row).content"
                  :created-at="userRowItem(row).createdAt"
                />
              </div>
            </article>

            <article
              v-else-if="isAssistantRow(row)"
              :data-scroll-row="row.id"
              :data-row-kind="row.kind"
              :data-streaming="assistantRowItem(row).status === 'generating'"
              class="mt-3 flex w-full min-w-0 first:mt-0"
            >
              <div class="flex w-full min-w-0 items-start">
                <div class="group/message group/assistant min-w-0 flex-1 pt-0.5">
                  <!-- T3 Code names the author for screen readers only; no avatar block. -->
                  <h3 class="sr-only select-none">{{ t('aiAssistant.dialogs.chat.assistant') }}</h3>
                  <AILocalRequestCard
                    v-for="request in (assistantRowItem(row).nativeRequests ?? []).filter(
                      (request) => request.request.type === 'permission',
                    )"
                    :key="request.request.requestId"
                    :request="request"
                    @respond="$emit('native-response', request, $event)"
                  />
                  <Teleport
                    v-for="request in (assistantRowItem(row).nativeRequests ?? []).filter(
                      (request) => request.request.type === 'user_input',
                    )"
                    :key="request.request.requestId"
                    :to="pendingUserInputTarget || 'body'"
                    :disabled="!pendingUserInputTarget"
                  >
                    <AINativeUserInput
                      :request="request"
                      @respond="emit('native-response', request, $event)"
                    />
                  </Teleport>
                  <AIComposerPendingUserInput
                    v-for="request in assistantRowItem(row).askUserRequests ?? []"
                    :key="`${request.runId}:${request.toolCallId}`"
                    :request="request"
                    :target="pendingUserInputTarget"
                    :active="request === firstPendingQuestion"
                    @ask-user-answer="(request, answer) => emit('ask-user-answer', request, answer)"
                    @ask-user-cancel="emit('ask-user-cancel', $event)"
                  />
                  <AIMessageContent
                    data-thread-find-text
                    v-if="assistantRowItem(row).content.trim()"
                    :content="assistantMessageContent(assistantRowItem(row))"
                    :muted="assistantRowItem(row).status === 'interrupted'"
                    v-bind="
                      assistantRowItem(row).status === 'interrupted'
                        ? {
                            role: 'status',
                            'data-testid': 'ai-workflow-interruption',
                          }
                        : {}
                    "
                    :generating="assistantRowItem(row).status === 'generating'"
                  />
                  <AIMemoryReceipt
                    v-if="assistantRowItem(row).memoryReceipt && terminalRow(row)"
                    :receipt="assistantRowItem(row).memoryReceipt!"
                  />
                  <p
                    v-if="assistantRowItem(row).status === 'error'"
                    class="mt-2 break-words text-xs text-destructive"
                    role="alert"
                  >
                    {{ getMessageStatusLabel(assistantRowItem(row)) }}
                  </p>
                  <div
                    v-if="
                      assistantRowItem(row).status !== 'generating' &&
                      (assistantRowItem(row).content.trim() ||
                        assistantStatus(assistantRowItem(row)))
                    "
                    class="mt-1.5 flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1 text-xs tabular-nums transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/assistant:opacity-100"
                    :class="
                      copiedMessageId === row.id || assistantStatus(assistantRowItem(row))
                        ? 'opacity-100'
                        : 'opacity-0'
                    "
                    data-testid="ai-message-actions"
                  >
                    <span
                      v-if="assistantStatus(assistantRowItem(row))"
                      class="rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-4"
                      :class="
                        aiUiHost.semanticToneStatusClass(
                          assistantStatus(assistantRowItem(row))?.tone ?? 'muted',
                        )
                      "
                      :data-status="assistantRowItem(row).status"
                      data-testid="ai-assistant-status-badge"
                    >
                      {{ assistantStatus(assistantRowItem(row))?.label }}
                    </span>
                    <Button
                      v-if="assistantRowItem(row).content.trim()"
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      class="text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                      :title="
                        copiedMessageId === row.id
                          ? t('aiAssistant.chatPage.message.copied')
                          : t('aiAssistant.chatPage.message.copy')
                      "
                      :aria-label="
                        copiedMessageId === row.id
                          ? t('aiAssistant.chatPage.message.copied')
                          : t('aiAssistant.chatPage.message.copy')
                      "
                      data-testid="ai-message-copy"
                      @click="copyMessage(row.id, assistantRowItem(row).content)"
                    >
                      <Check v-if="copiedMessageId === row.id" class="h-3.5 w-3.5" />
                      <Copy v-else class="h-3.5 w-3.5" />
                    </Button>
                    <AIMemorySave v-if="row.message.text.trim()" :content="row.message.text" />
                    <span
                      v-if="assistantRowItem(row).createdAt !== undefined"
                      class="whitespace-nowrap text-muted-foreground"
                      :title="formatMessageTimestampTooltip(assistantRowItem(row).createdAt)"
                      data-testid="ai-message-time"
                    >
                      {{ formatMessageTimestamp(assistantRowItem(row).createdAt) }}
                    </span>
                  </div>
                </div>
              </div>
            </article>

            <AIActivityTimeline
              v-else
              :rows="[row]"
              :context="boundaryFor(row)"
              :data-scroll-row="row.id"
              :data-row-kind="row.kind"
              :data-streaming="row.kind === 'working' ? liveStreaming : undefined"
              :class="activityRowSpacing(row)"
              @toggle-run="toggleRun"
              @toggle-work-group="toggleWorkGroup"
              @tool-decision="onToolDecision"
            />
          </template>

          <!-- Workflow decision surface: sits with the conversation (V2 §6.0) -->
          <div
            v-if="showWorkflowSurface"
            class="mt-6 space-y-3"
            data-testid="ai-workflow-message-surface"
          >
            <slot name="workflow-surface" />
          </div>
        </div>
      </template>

      <!-- Welcome / idle (no messages): content sits directly on the canvas, not in a dashboard card. -->
      <div
        v-else
        class="flex flex-col items-center justify-center"
        :class="toolMode === 'chat' && hasModels ? 'min-h-0 py-6' : 'min-h-[27rem] py-10'"
      >
        <div class="w-full max-w-xl text-center" data-testid="ai-welcome-state">
          <div
            v-if="toolMode !== 'chat'"
            class="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-[hsl(var(--surface-raised)/0.72)] text-[hsl(var(--foreground-muted))]"
            :class="aiUiHost.semanticElevationClass('raised')"
          >
            <component
              :is="
                toolMode === 'knowledge-capture'
                  ? NotebookPen
                  : toolMode === 'goal-create'
                    ? Sparkles
                    : toolMode === 'task-create'
                      ? ClipboardCheck
                      : Search
              "
              class="h-[18px] w-[18px]"
            />
          </div>
          <h2
            class="text-[22px] font-semibold tracking-[-0.025em] text-foreground"
            :class="toolMode !== 'chat' && 'mt-4'"
          >
            {{
              toolMode === 'chat'
                ? t('aiAssistant.chatPage.welcomeTitle')
                : t(`aiAssistant.chatPage.toolIntro.${getToolLocaleKey(toolMode)}.title`)
            }}
          </h2>
          <p
            class="mx-auto mt-2 max-w-md text-[13px] leading-6 text-[hsl(var(--foreground-muted))]"
          >
            {{
              toolMode === 'chat'
                ? t('aiAssistant.chatPage.welcomeDescription')
                : t(`aiAssistant.chatPage.toolIntro.${getToolLocaleKey(toolMode)}.description`)
            }}
          </p>

          <div
            v-if="toolMode === 'chat' && !hasModels"
            class="mt-6"
            data-testid="ai-welcome-no-model"
          >
            <div
              class="mx-auto flex max-w-md items-center gap-2 rounded-xl bg-[hsl(var(--surface-raised)/0.5)] px-3 py-2 text-left"
              :class="aiUiHost.semanticElevationClass('inset')"
            >
              <Settings2 class="h-4 w-4 shrink-0 text-muted-foreground" />
              <span class="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
                {{ t('aiAssistant.chatPage.noModel.description') }}
              </span>
              <button
                type="button"
                class="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                data-testid="ai-welcome-configure-ai"
                @click="$emit('configure-ai')"
              >
                {{ t('aiAssistant.chatPage.noModel.configure') }}
              </button>
            </div>

            <div class="mx-auto mt-4 grid max-w-md gap-1 @sm/ai:grid-cols-2">
              <button
                type="button"
                class="group flex items-center gap-2 rounded-xl bg-[hsl(var(--surface-raised)/0.28)] px-3 py-2 text-left text-[13px] text-[hsl(var(--foreground-muted))] shadow-[inset_0_0_0_1px_hsl(var(--border-subtle)/0.32)] transition-[background-color,box-shadow,color,transform] duration-150 hover:-translate-y-px hover:bg-[hsl(var(--surface-raised)/0.72)] hover:text-foreground hover:shadow-[inset_0_0_0_1px_hsl(var(--border-subtle)/0.72),0_6px_18px_-14px_rgba(0,0,0,0.55)]"
                data-testid="ai-welcome-create-goal"
                @click="$emit('create-goal')"
              >
                <span
                  class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[hsl(var(--selected)/0.72)] text-[hsl(var(--foreground-subtle))] transition-colors group-hover:text-foreground"
                >
                  <Target class="h-3.5 w-3.5" />
                </span>
                <span class="truncate">{{ t('aiAssistant.chatPage.noModel.createGoal') }}</span>
              </button>
              <button
                type="button"
                class="group flex items-center gap-2 rounded-xl bg-[hsl(var(--surface-raised)/0.28)] px-3 py-2 text-left text-[13px] text-[hsl(var(--foreground-muted))] shadow-[inset_0_0_0_1px_hsl(var(--border-subtle)/0.32)] transition-[background-color,box-shadow,color,transform] duration-150 hover:-translate-y-px hover:bg-[hsl(var(--surface-raised)/0.72)] hover:text-foreground hover:shadow-[inset_0_0_0_1px_hsl(var(--border-subtle)/0.72),0_6px_18px_-14px_rgba(0,0,0,0.55)]"
                data-testid="ai-welcome-quick-task"
                @click="$emit('quick-task')"
              >
                <span
                  class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[hsl(var(--selected)/0.72)] text-[hsl(var(--foreground-subtle))] transition-colors group-hover:text-foreground"
                >
                  <Plus class="h-3.5 w-3.5" />
                </span>
                <span class="truncate">{{ t('aiAssistant.chatPage.noModel.quickTask') }}</span>
              </button>
            </div>
          </div>

          <!-- Compact shortcut rows: suggestions, not dashboard cards. -->
          <div
            v-else-if="toolMode === 'chat'"
            class="mx-auto mt-6 grid max-w-lg gap-1 @sm/ai:grid-cols-2"
          >
            <button
              v-for="entry in shortcutEntries"
              :key="entry.mode"
              type="button"
              class="group flex items-center gap-2 rounded-xl bg-[hsl(var(--surface-raised)/0.28)] px-3 py-2 text-left text-[13px] text-[hsl(var(--foreground-muted))] shadow-[inset_0_0_0_1px_hsl(var(--border-subtle)/0.32)] transition-[background-color,box-shadow,color,transform] duration-150 hover:-translate-y-px hover:bg-[hsl(var(--surface-raised)/0.72)] hover:text-foreground hover:shadow-[inset_0_0_0_1px_hsl(var(--border-subtle)/0.72),0_6px_18px_-14px_rgba(0,0,0,0.55)]"
              :data-testid="`ai-welcome-entry-${entry.mode}`"
              @click="$emit('select-shortcut', entry.mode)"
            >
              <span
                class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[hsl(var(--selected)/0.72)] text-[hsl(var(--foreground-subtle))] transition-colors group-hover:text-foreground"
              >
                <component :is="entry.icon" class="h-3.5 w-3.5" />
              </span>
              <span class="min-w-0 flex-1">
                <span class="block truncate font-medium text-foreground">
                  {{ t(`aiAssistant.chatPage.shortcuts.${entry.localeKey}.title`) }}
                </span>
              </span>
            </button>
          </div>
        </div>

        <!-- Workflow surface also available before first message (tool mode) -->
        <div
          v-if="showWorkflowSurface"
          class="mt-6 w-full max-w-xl space-y-3"
          data-testid="ai-workflow-message-surface"
        >
          <slot name="workflow-surface" />
        </div>
      </div>
      <slot name="workflow-context" />
      <!-- Cancel the lane gap so an inactive anchor adds no scroll space. -->
      <div data-timeline-anchor-space aria-hidden="true" class="-mt-6 shrink-0" />
      <!--
        T3 Code timeline footer inset: the floating composer covers the bottom of
        this scroll viewport, so the list reserves its measured height. The spacer
        lives inside the observed content so the scroll anchoring pins to the end.
      -->
      <div
        v-if="contentInsetEndAdjustment > 0"
        aria-hidden="true"
        class="shrink-0"
        :style="{ height: `${contentInsetEndAdjustment}px` }"
        data-testid="ai-timeline-composer-inset"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  threadFindDocuments,
  useThreadFindHistory,
  type ThreadFindEntry,
  type ThreadFindHistory,
} from '../composables/threadFind';
import { selectMatch } from '../t3-parity/thread-find-selection';
import {
  stepThreadFindIndex,
  formatThreadFindCount,
  nextThreadFindAnnouncement,
  type ThreadFindAnnouncement,
} from '../t3-parity/thread-find';
import { readThreadFindPosition } from '../t3-parity/thread-find-position';
import {
  collectFindRuns,
  collectThreadFindRanges,
  observeThreadFindHighlights,
} from '../t3-parity/thread-find-highlights';
import { renderChatMarkdown } from '../markdown/chat-markdown';
import { preserveTimelineDisclosure } from '../composables/useTimelineScrollAnchoring';
import {
  Check,
  LoaderCircle,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  X,
  Copy,
  ClipboardCheck,
  NotebookPen,
  ImageIcon,
  Paperclip,
  Plus,
  Search,
  Settings2,
  Sparkles,
  Target,
} from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn/components/ui/button';
import { Input } from '@memoflow/ui-vue-shadcn/components/ui/input';
import type { LocalAgentRequestResponse } from '@memoflow/ai-contracts';
import AIComposerPendingUserInput from './AIComposerPendingUserInput.vue';
import AINativeUserInput from './AINativeUserInput.vue';
import AILocalRequestCard from './AILocalRequestCard.vue';
import AIMemoryReceipt from './AIMemoryReceipt.vue';
import AIMemorySave from './AIMemorySave.vue';
import AIMessageContent from './AIMessageContent.vue';
import AIUserMessageActions from './AIUserMessageActions.vue';
import AIUserMessageContent from './AIUserMessageContent.vue';
import { useWorkEntryLabels } from '../composables/useWorkEntryLabels';
import type { WorkLogEntry } from '../t3-parity/types';
import AIActivityTimeline from './AIActivityTimeline.vue';
import { getItemRunTiming, runTimingProjectionRevision } from '../composables/agentActivity';
import {
  createParityResolver,
  deriveChatTimelineRowsFromItems,
  type ChatTimelineBoundary,
} from '../t3-parity/chat-items-to-timeline';
import type { MessagesTimelineRow } from '../t3-parity/messages-timeline.logic';
import {
  getToolLocaleKey,
  type ChatAttachmentView,
  type ChatItem,
  type ChatToolApproval,
  type ChatNativeRequest,
  type ChatAskUserRequest,
  type ChatAskUserAnswer,
  type WorkflowMode,
} from '../composables/types';
import { aiUiHost } from '../ai-ui-host';
import { useAIFormatters } from '../composables/useAIFormatters';
import { getGoalWorkflowInterruptionMessage } from '../composables/error';

const props = withDefaults(
  defineProps<{
    timeline: ChatItem[];
    findHistory?: ThreadFindHistory;
    pendingUserInputTarget?: HTMLElement | null;
    conversationId?: string;
    toolMode: WorkflowMode;
    /** Whether AI shortcuts can proceed without redirecting to configuration. */
    hasModels?: boolean;
    /** Show workflow decision/actions + artifact surface near the timeline. */
    showWorkflowSurface?: boolean;
    canCaptureKnowledge?: boolean;
    /** Height of the floating composer that covers this viewport's bottom edge. */
    contentInsetEndAdjustment?: number;
  }>(),
  {
    hasModels: true,
    showWorkflowSurface: false,
    contentInsetEndAdjustment: 0,
  },
);

const emit = defineEmits<{
  'select-shortcut': [mode: WorkflowMode];
  'configure-ai': [];
  'create-goal': [];
  'quick-task': [];
  'native-response': [request: ChatNativeRequest, response: LocalAgentRequestResponse['response']];
  'tool-decision': [approval: ChatToolApproval, decision: 'approve' | 'decline'];
  'ask-user-answer': [request: ChatAskUserRequest, answer: ChatAskUserAnswer];
  'ask-user-cancel': [request: ChatAskUserRequest];
}>();

const shortcutEntries = computed(() =>
  [
    { mode: 'goal-create' as const, localeKey: 'goalCreate', icon: Sparkles },
    {
      mode: 'task-create' as const,
      localeKey: 'taskCreate',
      icon: ClipboardCheck,
    },
    {
      mode: 'knowledge-capture' as const,
      localeKey: 'knowledgeCapture',
      icon: NotebookPen,
    },
    { mode: 'knowledge-qa' as const, localeKey: 'knowledgeQa', icon: Search },
  ].filter((entry) => entry.mode !== 'knowledge-capture' || props.canCaptureKnowledge),
);

const viewport = ref<HTMLElement | null>(null);
const copiedMessageId = ref<string | null>(null);
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

async function copyMessage(messageId: string, content: string) {
  if (!content.trim() || typeof navigator === 'undefined' || !navigator.clipboard?.writeText)
    return;
  try {
    await navigator.clipboard.writeText(content);
  } catch {
    return;
  }
  copiedMessageId.value = messageId;
  if (copyResetTimer) clearTimeout(copyResetTimer);
  copyResetTimer = setTimeout(() => {
    if (copiedMessageId.value === messageId) copiedMessageId.value = null;
  }, 1600);
}

onBeforeUnmount(() => {
  if (copyResetTimer) clearTimeout(copyResetTimer);
});

defineExpose({ viewport, openFind, closeFind });

const { t, te, locale } = useI18n();

const firstPendingQuestion = computed(() =>
  props.timeline
    .flatMap((item) => item.askUserRequests ?? [])
    .find((request) => request.status === 'pending'),
);

const { getMessageStatusLabel, formatMessageTimestamp, formatMessageTimestampTooltip } =
  useAIFormatters();

/**
 * T3 Code's assistant meta row suppresses the completed badge and surfaces the
 * terminal status otherwise. MemoFlow maps those states onto its semantic tones
 * and reuses the B2 interrupted wording.
 */
function assistantStatus(item: ChatItem): { tone: 'destructive' | 'muted'; label: string } | null {
  switch (item.status) {
    case 'error':
      return { tone: 'destructive', label: t('aiAssistant.activity.error') };
    case 'aborted':
      return { tone: 'muted', label: t('aiAssistant.activity.cancelled') };
    case 'interrupted':
      return { tone: 'muted', label: t('aiAssistant.activity.interrupted') };
    default:
      return null;
  }
}

/**
 * T3 Code renders image attachments as media, with profile-owned previews on replay.
 */
function rowImageAttachments(item: ChatItem): ChatAttachmentView[] {
  return (item.attachments ?? []).filter(
    (attachment) => attachment.mediaType.startsWith('image/') && Boolean(attachment.previewDataUrl),
  );
}

function rowFileAttachments(item: ChatItem): ChatAttachmentView[] {
  return (item.attachments ?? []).filter(
    (attachment) => !(attachment.mediaType.startsWith('image/') && attachment.previewDataUrl),
  );
}
const expandedRunIds = ref(new Set<string>());
const expandedWorkGroupIds = ref(new Set<string>());

function toggleRun(runId: string, currentlyExpanded: boolean) {
  preserveTimelineDisclosure(viewport.value, () => {
    const next = new Set(expandedRunIds.value);
    if (currentlyExpanded) next.delete(runId);
    else next.add(runId);
    expandedRunIds.value = next;
  });
}

function toggleWorkGroup(groupId: string, currentlyExpanded: boolean) {
  preserveTimelineDisclosure(viewport.value, () => {
    const next = new Set(expandedWorkGroupIds.value);
    if (currentlyExpanded) next.delete(groupId);
    else next.add(groupId);
    expandedWorkGroupIds.value = next;
  });
}

function onToolDecision(approval: ChatToolApproval, decision: 'approve' | 'decline') {
  emit('tool-decision', approval, decision);
}

/**
 * Row rhythm follows T3's timeline: assistant prose and cards keep their own
 * block spacing while work/fold rows sit tight against the message they belong
 * to. Expressed on MemoFlow's Tailwind scale, not T3's raw values.
 */
function activityRowSpacing(row: MessagesTimelineRow): string {
  switch (row.kind) {
    case 'turn-fold':
    case 'attempt-fold':
    case 'context-compaction':
      return 'mt-3 first:mt-0';
    default:
      return 'mt-1.5 first:mt-0';
  }
}

// Search the expanded projection, independently of the reader's disclosure state.
const findOpen = ref(false);
const findQuery = ref('');
const findIndex = ref(0);
const findInput = ref<InstanceType<typeof Input> | null>(null);
const findExpandedRuns = ref(new Set<string>());
const findExpandedGroups = ref(new Set<string>());
const parityResolver = computed(() =>
  createParityResolver({
    t: (key, params) => (params ? t(key, params) : t(key)),
    te,
    isZh: locale.value.toLowerCase().startsWith('zh'),
  }),
);

function projectRows(
  options: {
    expandedRunIds?: ReadonlySet<string>;
    expandedWorkGroupIds?: ReadonlySet<string>;
  },
  timeline = props.timeline,
) {
  return deriveChatTimelineRowsFromItems(
    { timeline, getRunTiming: getItemRunTiming },
    {
      ...(options.expandedRunIds ? { expandedRunIds: options.expandedRunIds } : {}),
      ...(options.expandedWorkGroupIds
        ? { expandedWorkGroupIds: options.expandedWorkGroupIds }
        : {}),
      resolve: parityResolver.value,
    },
  );
}

const { describeWorkEntry, groupSummary } = useWorkEntryLabels();
function workEntryFindText(entry: WorkLogEntry): string[] {
  if (entry.structuredPayload?.type === 'approval') return [];
  return [describeWorkEntry(entry).label];
}

function projectFindEntries(timeline: ChatItem[]): ThreadFindEntry[] {
  const first = projectRows({}, timeline);
  const runs = new Set(
    first.rows.flatMap((row) =>
      row.kind === 'turn-fold' || row.kind === 'attempt-fold' ? [row.runId] : [],
    ),
  );
  const second = projectRows({ expandedRunIds: runs }, timeline);
  const groups = new Set(
    second.rows.flatMap((row) => ('groupId' in row && row.groupId ? [row.groupId] : [])),
  );
  const all = projectRows({ expandedRunIds: runs, expandedWorkGroupIds: groups }, timeline);
  return all.rows.flatMap((row) => {
    let texts: string[] = [];
    if (row.kind === 'message') {
      if (row.message.role === 'user') texts = [row.message.text];
      else if (row.message.text.trim()) {
        const scope = document.createElement('div');
        scope.innerHTML = renderChatMarkdown(row.message.text, {
          copyCode: '',
          copyTable: '',
          copied: '',
          details: '',
          showCode: '',
          showDiagram: '',
          mermaidError: '',
        });
        texts = collectFindRuns(scope).map((run) => run.text);
      }
    }
    if (row.kind === 'work') texts = row.groupedEntries.flatMap(workEntryFindText);
    if (row.kind === 'work-live') texts = workEntryFindText(row.entry);
    if (row.kind === 'work-toggle') texts = [groupSummary(row)];
    const workRunId =
      row.kind === 'work'
        ? (row.groupedEntries[0]?.runId ?? null)
        : row.kind === 'work-live'
          ? (row.entry.runId ?? null)
          : null;
    const groupId =
      'groupId' in row && row.groupId
        ? row.groupId
        : row.kind === 'work' && row.id.endsWith(':details')
          ? row.id.slice(0, -':details'.length)
          : null;
    return texts.length
      ? [
          {
            rowId: row.id,
            runId:
              row.kind === 'message'
                ? row.message.runId
                : 'runId' in row
                  ? (row.runId ?? null)
                  : workRunId,
            groupId,
            texts,
          },
        ]
      : [];
  });
}
const findEntries = computed(() => {
  void runTimingProjectionRevision.value;
  return projectFindEntries(props.timeline);
});
const {
  documents: olderDocuments,
  loading: searchingOlder,
  failed: olderFailed,
  visiblePage,
  showPage,
  retry,
} = useThreadFindHistory(
  () => props.findHistory,
  () => (findOpen.value ? findQuery.value.trim() : ''),
  () => locale.value,
  projectFindEntries,
);
const findDocuments = computed(() =>
  findOpen.value && findQuery.value.trim()
    ? [...olderDocuments.value, ...threadFindDocuments(findEntries.value, findQuery.value.trim())]
    : [],
);
const selection = computed(() => selectMatch(findDocuments.value, { index: findIndex.value }));
const findTotal = computed(() => selection.value.totalMatches);
const findLabel = computed(() =>
  findQuery.value.trim() ? formatThreadFindCount(findIndex.value, findTotal.value) : '',
);
const findAnnouncement = ref<ThreadFindAnnouncement | null>(null);
let navigationId = 0;
function announceFind() {
  findAnnouncement.value = nextThreadFindAnnouncement(findAnnouncement.value, {
    navigationId: ++navigationId,
    text: searchingOlder.value
      ? t('aiAssistant.chatPage.find.searching')
      : olderFailed.value
        ? t('aiAssistant.chatPage.find.retry')
        : findLabel.value,
    settled: true,
    provisional: searchingOlder.value || olderFailed.value,
  });
}
let highlights: ReturnType<typeof observeThreadFindHighlights>;
let activeRange: Range | null = null;
function readSelection() {
  const { document: match, occurrence } = selection.value;
  return {
    activeRowId: match?.entryId ?? null,
    activeOccurrence: occurrence,
    navigationId,
    onActiveRange: (range: Range | null) => {
      activeRange = range;
    },
  };
}
watch(
  [viewport, () => (findOpen.value ? findQuery.value.trim() : '')],
  ([container, query], _, onCleanup) => {
    if (!container || !query) return;
    highlights = observeThreadFindHighlights(container, query, readSelection);
    onCleanup(() => {
      highlights?.dispose();
      highlights = undefined;
      activeRange = null;
    });
  },
  { flush: 'post' },
);
let findGeneration = 0;
async function revealFind() {
  const generation = ++findGeneration;
  const { document: match, occurrence } = selection.value;
  // Even a jump back to recent messages must cancel a pending older page read.
  const shown = showPage(match?.beforeCreatedAt);
  if (match?.beforeCreatedAt !== undefined) {
    await shown;
    if (generation !== findGeneration || !findOpen.value) return;
  }
  findExpandedRuns.value = new Set(match?.runId ? [match.runId] : []);
  findExpandedGroups.value = new Set(match?.groupId ? [match.groupId] : []);
  await nextTick();
  if (generation !== findGeneration || !viewport.value || !findOpen.value) return;
  const el = viewport.value;
  highlights?.select();
  const row = Array.from(el.querySelectorAll<HTMLElement>('[data-scroll-row]')).find(
    (row) => row.dataset.scrollRow === match?.entryId,
  );
  if (row && match) {
    // Enter free reading before jumping, so streaming/resizes retain this hit.
    el.dispatchEvent(new Event('touchmove'));
    const range =
      activeRange && row.contains(activeRange.startContainer)
        ? activeRange
        : collectThreadFindRanges(row, findQuery.value.trim())[occurrence]?.range;
    const parent = range?.startContainer.parentElement;
    const fold = parent?.closest('[data-thread-find-fold]');
    if (
      range &&
      fold &&
      range.getBoundingClientRect().bottom > fold.getBoundingClientRect().bottom
    ) {
      fold.dispatchEvent(new Event('beforematch'));
      await nextTick();
      if (generation !== findGeneration) return;
    }
    for (
      let details = parent?.closest('details');
      details && row.contains(details);
      details = details.parentElement?.closest('details')
    ) {
      details.open = true;
    }
    const target = range?.getBoundingClientRect?.() ?? row.getBoundingClientRect();
    el.scrollTop += target.top - el.getBoundingClientRect().top - 64;
    el.dispatchEvent(new Event('scroll'));
  }
}
function onFindInputKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  const mod = /Mac/i.test(navigator.platform)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
  if (event.key !== 'Enter' && !(mod && !event.altKey && event.key.toLowerCase() === 'g')) return;
  event.preventDefault();
  event.stopPropagation();
  stepFind(event.shiftKey ? -1 : 1);
}
function stepFind(delta: number) {
  findIndex.value = stepThreadFindIndex(findIndex.value, findTotal.value, delta);
  announceFind();
  void revealFind();
}
function openFind() {
  findOpen.value = true;
  void nextTick(() => {
    const input = findInput.value?.$el as HTMLInputElement | undefined;
    input?.focus();
    input?.select();
  });
}
function closeFind() {
  findGeneration++;
  findOpen.value = false;
  findAnnouncement.value = null;
  findQuery.value = '';
  findExpandedRuns.value = new Set();
  findExpandedGroups.value = new Set();
}
function findKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
    // Only the mounted, visible conversation owns the shortcut.
    if (!viewport.value?.isConnected || viewport.value.closest('[style*="display: none"]')) return;
    event.preventDefault();
    openFind();
  } else if (event.key === 'Escape' && findOpen.value) {
    event.preventDefault();
    closeFind();
  }
}
onMounted(() => window.addEventListener('keydown', findKeydown));
onBeforeUnmount(() => {
  window.removeEventListener('keydown', findKeydown);
  closeFind();
});
watch(() => props.conversationId, closeFind);
function findFromViewport(query: string) {
  if (!viewport.value || !query.trim() || !findTotal.value) return 0;
  const entries = findEntries.value;
  const order = new Map(entries.map((entry, index) => [entry.rowId, index]));
  const start = readThreadFindPosition(
    viewport.value,
    query.trim(),
    (rowId) => {
      if (order.has(rowId)) return rowId;
      const fold = timelineRows.value.find((row) => row.id === rowId);
      if (fold?.kind === 'turn-fold' || fold?.kind === 'attempt-fold')
        return entries.find((entry) => entry.runId === fold.runId)?.rowId;
      return undefined;
    },
    props.contentInsetEndAdjustment,
  );
  return selectMatch(findDocuments.value, { start }).activeIndex;
}
watch(
  [findQuery, findDocuments],
  ([query, documents], [previousQuery, previousDocuments]) => {
    if (!findOpen.value) return;
    const previous = selectMatch(previousDocuments, { index: findIndex.value });
    if (query === previousQuery && previous.document) {
      const start = { entryId: previous.document.entryId, occurrence: previous.occurrence };
      const current = selectMatch(documents, { start });
      if (current.document?.entryId === start.entryId && current.occurrence === start.occurrence) {
        findIndex.value = current.activeIndex;
        return;
      }
    }
    findIndex.value = findFromViewport(query);
    if (query !== previousQuery) announceFind();
    void revealFind();
  },
  { flush: 'post' },
);
watch(
  searchingOlder,
  (loading) => {
    if (!loading && findOpen.value && findQuery.value.trim()) announceFind();
  },
  { flush: 'post' },
);

function visibleRows(timeline: ChatItem[]) {
  void runTimingProjectionRevision.value;
  return projectRows(
    {
      expandedRunIds: new Set([...expandedRunIds.value, ...findExpandedRuns.value]),
      expandedWorkGroupIds: new Set([...expandedWorkGroupIds.value, ...findExpandedGroups.value]),
    },
    timeline,
  );
}
const timelineProjection = computed(() => visibleRows(props.timeline));
const olderProjection = computed(() =>
  visiblePage.value.length ? visibleRows(visiblePage.value) : undefined,
);
const timelineRows = computed(() => {
  const recent = timelineProjection.value.rows;
  const earlier = olderProjection.value?.rows;
  if (!earlier) return recent;
  const selected = earlier.findIndex((row) => row.id === selection.value.document?.entryId);
  return selected < 0
    ? recent
    : [...earlier.slice(Math.max(0, selected - 8), selected + 9), ...recent];
});
function boundaryFor(row: MessagesTimelineRow) {
  const earlier = olderProjection.value;
  return earlier?.rows.includes(row) ? earlier.boundary : timelineBoundary.value;
}
const timelineBoundary = computed<ChatTimelineBoundary>(() => timelineProjection.value.boundary);

const liveStreaming = computed(() => {
  const boundary = timelineBoundary.value;
  return boundary.isWorking && boundary.phase !== 'waiting';
});

type MessageTimelineRow = Extract<MessagesTimelineRow, { kind: 'message' }>;

/**
 * The template renders one branch per author, so each guard must narrow to its
 * own role. Claiming the whole message variant in both guards leaves the
 * `v-else-if` with nothing after the first guard's negation and collapses the
 * row to `never`.
 */
type MessageRowForRole<Role extends MessageTimelineRow['message']['role']> = MessageTimelineRow & {
  message: MessageTimelineRow['message'] & { role: Role };
};

function isUserRow(row: MessagesTimelineRow): row is MessageRowForRole<'user'> {
  return row.kind === 'message' && row.message.role === 'user';
}

function isAssistantRow(row: MessagesTimelineRow): row is MessageRowForRole<'assistant'> {
  return row.kind === 'message' && row.message.role === 'assistant';
}

const EMPTY_ITEM: ChatItem = { id: 'empty', role: 'assistant', content: '', status: 'success' };

function userRowItem(row: { id: string }): ChatItem {
  return (
    timelineBoundary.value.itemByEntryId.get(row.id) ??
    olderProjection.value?.boundary.itemByEntryId.get(row.id) ??
    EMPTY_ITEM
  );
}

function terminalRow(row: { id: string }) {
  const item = assistantRowItem(row);
  const text = item.items?.filter(
    (entry) => entry.kind === 'assistant_text' && entry.content.trim(),
  );
  return text?.length
    ? row.id === `${item.id}#${text[text.length - 1]!.itemId}`
    : row.id === item.id;
}

function assistantRowItem(row: { id: string }): ChatItem {
  return (
    timelineBoundary.value.itemByEntryId.get(row.id) ??
    olderProjection.value?.boundary.itemByEntryId.get(row.id) ??
    EMPTY_ITEM
  );
}

/** Narrow the interruption once; repeated item reads lose the template's guard. */
function assistantMessageContent(item: ChatItem): string {
  const interruption = item.workflowInterruption;
  return interruption ? getGoalWorkflowInterruptionMessage(interruption, t) : item.content;
}
</script>

<style>
[data-thread-find-highlights]::highlight(memoflow-thread-find),
[data-thread-find-highlights] ::highlight(memoflow-thread-find) {
  color: var(--app-theme-search-match-foreground, oklch(0.216164 0.028283 77.423));
  background-color: var(--app-theme-search-match-background, oklch(0.915 0.11 85));
}
.dark [data-thread-find-highlights]::highlight(memoflow-thread-find),
.dark [data-thread-find-highlights] ::highlight(memoflow-thread-find) {
  color: var(--app-theme-search-match-foreground, oklch(0.970151 0 0));
  background-color: var(--app-theme-search-match-background, oklch(0.55 0.1 85));
}

[data-thread-find-highlights]::highlight(memoflow-thread-find-active),
[data-thread-find-highlights] ::highlight(memoflow-thread-find-active) {
  color: var(--app-theme-search-match-active-foreground, oklch(0.216164 0.028283 77.423));
  background-color: var(
    --app-theme-search-match-active-background,
    oklch(0.774202 0.151946 74.331)
  );
}
</style>

<style scoped>
[data-testid='ai-message-panel'] {
  overflow-anchor: none;
}
</style>

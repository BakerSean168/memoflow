<template>
  <div
    ref="viewport"
    class="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-stable px-4 py-5 @md/ai:px-6 @xl/ai:px-10"
    data-testid="ai-message-panel"
  >
    <form
      v-if="findOpen"
      class="sticky top-0 z-30 mb-3 flex items-center gap-2 rounded-lg border bg-background p-2 shadow-sm"
      role="search"
      @submit.prevent="stepFind(1)"
    >
      <Input
        ref="findInput"
        v-model="findQuery"
        :aria-label="t('aiAssistant.chatPage.find.placeholder')"
        :placeholder="t('aiAssistant.chatPage.find.placeholder')"
        class="min-w-0 flex-1 bg-transparent text-sm outline-none"
        data-testid="ai-thread-find-input"
        @keydown.esc.stop.prevent="closeFind"
        @keydown.enter.shift.prevent="stepFind(-1)"
      />
      <span role="status" class="text-xs tabular-nums" data-testid="ai-thread-find-count">{{
        formatThreadFindCount(findIndex, findMatches.length)
      }}</span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        :aria-label="t('aiAssistant.chatPage.find.previous')"
        :disabled="!findMatches.length"
        @click="stepFind(-1)"
        >↑</Button
      >
      <Button
        type="submit"
        variant="ghost"
        size="sm"
        :aria-label="t('aiAssistant.chatPage.find.next')"
        :disabled="!findMatches.length"
        >↓</Button
      >
      <Button
        type="button"
        variant="ghost"
        size="sm"
        :aria-label="t('aiAssistant.chatPage.find.close')"
        @click="closeFind"
        >×</Button
      >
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
            <article
              v-if="row.kind === 'user-message'"
              :data-scroll-row="row.id"
              :data-row-kind="row.kind"
              class="@container group/message mt-6 flex w-full min-w-0 flex-col items-end gap-1 first:mt-0"
              :class="row.groupedWithNext ? '-mb-3' : ''"
            >
              <!-- T3 Code renders user media above the bubble as its own shape. -->
              <div
                v-if="rowImageAttachments(row).length"
                class="flex max-w-4/5 min-w-0 justify-end"
                data-testid="ai-message-images"
              >
                <div
                  class="grid gap-1"
                  :class="
                    rowImageAttachments(row).length === 1
                      ? 'w-fit max-w-full grid-cols-1'
                      : 'w-80 max-w-full grid-cols-2'
                  "
                >
                  <div
                    v-for="(attachment, attachmentIndex) in rowImageAttachments(row)"
                    :key="`${row.id}:image:${attachmentIndex}`"
                    class="overflow-hidden rounded-2xl border border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised))]"
                  >
                    <img
                      :src="attachment.previewDataUrl"
                      :alt="attachment.filename || ''"
                      class="block transform-gpu object-contain"
                      :class="
                        rowImageAttachments(row).length === 1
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
                v-if="row.item.content.trim() || rowFileAttachments(row).length"
                class="relative max-w-4/5 min-w-0 rounded-2xl bg-[hsl(var(--surface-raised))] px-3 py-2 text-[13.5px] leading-6 text-foreground"
                :class="[
                  aiUiHost.semanticElevationClass('raised'),
                  row.groupedWithPrevious ? 'rounded-tr-md' : '',
                  row.groupedWithNext ? 'rounded-br-md' : '',
                ]"
              >
                <h3 class="sr-only select-none">{{ t('aiAssistant.dialogs.chat.you') }}</h3>
                <div v-if="rowFileAttachments(row).length" class="mb-2 flex flex-wrap gap-1.5">
                  <span
                    v-for="(attachment, attachmentIndex) in rowFileAttachments(row)"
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
                  v-if="row.item.content.trim()"
                  :content="row.item.content"
                  :find-active="findOpen && !!findQuery.trim()"
                />
                <!-- T3 Code floats user actions beside grouped bubbles on wide, fine-pointer lanes. -->
                <div
                  v-if="row.groupedWithNext"
                  class="absolute end-full top-1/2 me-2 hidden w-max max-w-[calc(20cqw-0.5rem)] -translate-y-1/2 items-center opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/message:opacity-100 @min-[37rem]:pointer-fine:flex"
                  data-testid="ai-user-message-meta-float"
                >
                  <AIUserMessageActions
                    :content="row.item.content"
                    :created-at="row.item.createdAt"
                  />
                </div>
              </div>
              <!-- T3 Code: timestamp, copy and copy prompt link share one hover-revealed row. -->
              <div
                v-if="row.item.createdAt !== undefined || row.item.content.trim()"
                class="flex max-w-4/5 flex-wrap items-center justify-end pe-1 opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/message:opacity-100"
                :class="row.groupedWithNext ? '@min-[37rem]:pointer-fine:hidden' : ''"
                data-testid="ai-user-message-meta"
              >
                <AIUserMessageActions
                  :content="row.item.content"
                  :created-at="row.item.createdAt"
                />
              </div>
            </article>

            <article
              v-else-if="row.kind === 'assistant-message'"
              :data-scroll-row="row.id"
              :data-row-kind="row.kind"
              :data-streaming="row.item.status === 'generating'"
              class="mt-3 flex w-full min-w-0 first:mt-0"
            >
              <div class="flex w-full min-w-0 items-start">
                <div class="group/message group/assistant min-w-0 flex-1 pt-0.5">
                  <!-- T3 Code names the author for screen readers only; no avatar block. -->
                  <h3 class="sr-only select-none">{{ t('aiAssistant.dialogs.chat.assistant') }}</h3>
                  <AILocalRequestCard
                    v-for="request in row.item.nativeRequests ?? []"
                    :key="request.request.requestId"
                    :request="request"
                    @respond="$emit('native-response', request, $event)"
                  />
                  <section
                    v-for="request in row.item.askUserRequests ?? []"
                    :key="`${request.runId}:${request.toolCallId}`"
                    class="mb-3 min-w-0 overflow-hidden rounded-xl border border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised)/0.35)]"
                    :data-ask-user-status="request.status"
                    data-testid="ai-ask-user-request"
                  >
                    <!-- T3 Code collapses answered questions into question + chosen answer rows. -->
                    <template v-if="request.status === 'answered'">
                      <button
                        type="button"
                        class="flex w-full min-w-0 items-start gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--surface-raised)/0.5)]"
                        :aria-expanded="isAnsweredExpanded(request.toolCallId)"
                        data-testid="ai-ask-user-summary-toggle"
                        @click="toggleAnsweredExpanded(request.toolCallId)"
                      >
                        <span class="min-w-0 flex-1 truncate text-sm text-muted-foreground">
                          {{
                            askUserQuestions(request).length > 1
                              ? t('aiAssistant.local.answeredQuestions', {
                                  count: askUserQuestions(request).length,
                                })
                              : request.question
                          }}
                        </span>
                        <span
                          v-if="
                            askUserQuestions(request).length === 1 &&
                            askUserAnswerText(request, askUserQuestions(request)[0]!)
                          "
                          class="min-w-0 max-w-1/2 truncate text-sm text-foreground"
                          data-testid="ai-ask-user-answer"
                        >
                          {{ askUserAnswerText(request, askUserQuestions(request)[0]!) }}
                        </span>
                        <ChevronDown
                          v-if="isAnsweredExpanded(request.toolCallId)"
                          class="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                        <ChevronRight
                          v-else
                          class="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden="true"
                        />
                      </button>
                      <div
                        v-if="isAnsweredExpanded(request.toolCallId)"
                        class="space-y-1.5 border-t border-[hsl(var(--border-subtle))] px-3 py-2"
                        data-testid="ai-ask-user-history"
                      >
                        <div
                          v-for="question in askUserQuestions(request)"
                          :key="question.question"
                          class="space-y-0.5"
                        >
                          <p class="whitespace-pre-wrap text-sm text-muted-foreground">
                            {{ question.header }} · {{ question.question }}
                          </p>
                          <p
                            v-if="askUserAnswerText(request, question)"
                            class="ps-3 whitespace-pre-wrap text-sm text-foreground"
                          >
                            {{ askUserAnswerText(request, question) }}
                          </p>
                        </div>
                      </div>
                    </template>

                    <form
                      v-else
                      class="min-w-0 px-3 pt-2.5 pb-3"
                      @submit.prevent="nextAskUser(request)"
                    >
                      <div class="flex items-start gap-2">
                        <span
                          v-if="activeAskUserQuestion(request)?.header"
                          class="shrink-0 rounded-md bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground"
                          data-testid="ai-ask-user-header"
                        >
                          {{ activeAskUserQuestion(request)?.header }}
                        </span>
                        <p class="min-w-0 flex-1 text-xs text-muted-foreground">
                          {{ t('aiAssistant.local.question') }}
                        </p>
                        <span
                          v-if="askUserQuestions(request).length > 1"
                          class="shrink-0 text-xs tabular-nums text-muted-foreground"
                          data-testid="ai-ask-user-progress"
                        >
                          {{ askUserQuestionIndex(request) + 1 }}/{{
                            askUserQuestions(request).length
                          }}
                        </span>
                        <span
                          v-if="request.status !== 'pending'"
                          class="shrink-0 text-xs text-muted-foreground"
                          role="status"
                        >
                          {{ t(`aiAssistant.local.${request.status}`) }}
                        </span>
                        <button
                          v-if="request.status === 'pending' || request.status === 'sending'"
                          type="button"
                          class="-me-1 -mt-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 disabled:pointer-events-none disabled:opacity-50"
                          :disabled="request.status !== 'pending'"
                          :aria-label="t('aiAssistant.local.cancel')"
                          :title="t('aiAssistant.local.cancel')"
                          data-testid="ai-ask-user-cancel"
                          @click="$emit('ask-user-cancel', request)"
                        >
                          <X class="size-3.5" aria-hidden="true" />
                        </button>
                      </div>
                      <p
                        class="mt-1 whitespace-pre-wrap break-words text-sm font-medium text-foreground"
                      >
                        {{ activeAskUserQuestion(request)?.question }}
                      </p>
                      <p
                        v-if="request.errorMessage"
                        role="alert"
                        class="mt-1.5 text-xs text-destructive"
                      >
                        {{ request.errorMessage }}
                      </p>
                      <p
                        v-if="askUserErrors[request.toolCallId]"
                        role="alert"
                        class="mt-1.5 text-xs text-destructive"
                      >
                        {{ askUserErrors[request.toolCallId] }}
                      </p>
                      <div
                        v-if="activeAskUserQuestion(request)?.options?.length"
                        class="mt-2 space-y-0.5"
                        :role="
                          activeAskUserQuestion(request)?.selectionMode === 'multi_select'
                            ? 'group'
                            : 'radiogroup'
                        "
                        :aria-label="activeAskUserQuestion(request)?.question"
                      >
                        <button
                          v-for="option in activeAskUserQuestion(request)?.options"
                          :key="option.label"
                          type="button"
                          :role="
                            activeAskUserQuestion(request)?.selectionMode === 'multi_select'
                              ? 'checkbox'
                              : 'radio'
                          "
                          :aria-checked="isAskUserOptionSelected(request, option.label)"
                          :disabled="request.status !== 'pending'"
                          data-testid="ai-ask-user-option"
                          class="group flex w-full items-start gap-2.5 rounded-md py-1.5 ps-2 pe-2 text-left outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25 disabled:pointer-events-none disabled:opacity-50"
                          :class="
                            isAskUserOptionSelected(request, option.label)
                              ? 'bg-[hsl(var(--selected)/0.6)] text-foreground'
                              : 'text-foreground/70 hover:bg-muted/30'
                          "
                          @click="selectAskUserOption(request, option.label)"
                        >
                          <span
                            class="pointer-events-none mt-0.5 flex size-4 shrink-0 items-center justify-center"
                            aria-hidden="true"
                          >
                            <span
                              class="flex size-4 items-center justify-center border border-foreground/55"
                              :class="
                                activeAskUserQuestion(request)?.selectionMode === 'multi_select'
                                  ? 'rounded-sm'
                                  : 'rounded-full'
                              "
                            >
                              <span
                                v-if="isAskUserOptionSelected(request, option.label)"
                                class="bg-primary"
                                :class="
                                  activeAskUserQuestion(request)?.selectionMode === 'multi_select'
                                    ? 'size-2.5 rounded-sm'
                                    : 'size-2 rounded-full'
                                "
                              />
                            </span>
                          </span>
                          <span class="min-w-0 flex-1">
                            <span class="block text-sm font-medium">{{ option.label }}</span>
                            <span
                              v-if="option.description && option.description !== option.label"
                              class="mt-0.5 block text-xs leading-5 text-muted-foreground"
                            >
                              {{ option.description }}
                            </span>
                          </span>
                        </button>
                      </div>
                      <p
                        v-if="activeAskUserQuestion(request)?.selectionMode === 'multi_select'"
                        class="mt-1 ps-2 text-xs text-muted-foreground"
                      >
                        {{ t('aiAssistant.local.selectAllThatApply') }}
                      </p>
                      <label class="mt-2 block space-y-1">
                        <span class="block text-xs text-muted-foreground">
                          {{ t('aiAssistant.local.otherAnswer') }}
                        </span>
                        <Input
                          :model-value="askUserFreeText(request) ?? ''"
                          class="h-8 w-full rounded-md border bg-background px-2 text-sm"
                          :maxlength="4000"
                          :disabled="request.status !== 'pending'"
                          data-testid="ai-ask-user-free-text"
                          @update:model-value="setAskUserFreeText(request, $event)"
                        />
                      </label>
                      <div class="mt-2 flex flex-wrap items-center gap-2">
                        <Button
                          v-if="
                            askUserQuestionIndex(request) > 0 &&
                            (request.status === 'pending' || request.status === 'sending')
                          "
                          type="button"
                          variant="ghost"
                          size="sm"
                          :disabled="request.status !== 'pending'"
                          data-testid="ai-ask-user-previous"
                          @click="previousAskUserQuestion(request)"
                        >
                          {{ t('aiAssistant.local.previousQuestion') }}
                        </Button>
                        <Button
                          v-if="
                            askUserNeedsAdvance(request) &&
                            (request.status === 'pending' || request.status === 'sending')
                          "
                          type="submit"
                          size="sm"
                          :disabled="request.status !== 'pending'"
                          data-testid="ai-ask-user-submit"
                        >
                          {{
                            askUserQuestionIndex(request) < askUserQuestions(request).length - 1
                              ? t('aiAssistant.local.nextQuestion')
                              : t('aiAssistant.local.answer')
                          }}
                        </Button>
                      </div>
                    </form>
                  </section>
                  <AIMessageContent
                    data-thread-find-text
                    v-if="row.item.content.trim()"
                    :content="
                      row.item.workflowInterruption
                        ? getGoalWorkflowInterruptionMessage(row.item.workflowInterruption, t)
                        : row.item.content
                    "
                    :muted="row.item.status === 'interrupted'"
                    v-bind="
                      row.item.status === 'interrupted'
                        ? {
                            role: 'status',
                            'data-testid': 'ai-workflow-interruption',
                          }
                        : {}
                    "
                    :generating="row.item.status === 'generating'"
                  />
                  <p
                    v-if="row.item.status === 'error'"
                    class="mt-2 break-words text-xs text-destructive"
                    role="alert"
                  >
                    {{ getMessageStatusLabel(row.item) }}
                  </p>
                  <div
                    v-if="
                      row.item.status !== 'generating' &&
                      (row.item.content.trim() || assistantStatus(row))
                    "
                    class="mt-1.5 flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1 text-xs tabular-nums transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/assistant:opacity-100"
                    :class="
                      copiedMessageId === row.id || assistantStatus(row)
                        ? 'opacity-100'
                        : 'opacity-0'
                    "
                    data-testid="ai-message-actions"
                  >
                    <span
                      v-if="assistantStatus(row)"
                      class="rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-4"
                      :class="
                        aiUiHost.semanticToneStatusClass(assistantStatus(row)?.tone ?? 'muted')
                      "
                      :data-status="row.item.status"
                      data-testid="ai-assistant-status-badge"
                    >
                      {{ assistantStatus(row)?.label }}
                    </span>
                    <Button
                      v-if="row.item.content.trim()"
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
                      @click="copyMessage(row.id, row.item.content)"
                    >
                      <Check v-if="copiedMessageId === row.id" class="h-3.5 w-3.5" />
                      <Copy v-else class="h-3.5 w-3.5" />
                    </Button>
                    <span
                      v-if="row.item.createdAt !== undefined"
                      class="whitespace-nowrap text-muted-foreground"
                      :title="formatMessageTimestampTooltip(row.item.createdAt)"
                      data-testid="ai-message-time"
                    >
                      {{ formatMessageTimestamp(row.item.createdAt) }}
                    </span>
                  </div>
                </div>
              </div>
            </article>

            <AIActivityTimeline
              v-else
              :rows="[row]"
              :data-scroll-row="row.id"
              :data-row-kind="row.kind"
              :data-streaming="row.kind === 'working' ? row.turn.isActive : undefined"
              :class="activityRowSpacing(row)"
              @toggle-turn="toggleTurn"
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
                      : toolMode === 'knowledge-qa'
                        ? Search
                        : MemoFlowAiIcon
              "
              class="h-[18px] w-[18px]"
            />
          </div>
          <h2 class="mt-4 text-[22px] font-semibold tracking-[-0.025em] text-foreground">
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
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import {
  collectThreadFindMatches,
  collectRowFindRanges,
  paintThreadFindHighlights,
  clearThreadFindHighlights,
  stepThreadFindIndex,
  formatThreadFindCount,
  type ThreadFindEntry,
} from '../composables/threadFind';
import { renderChatMarkdown } from '../markdown/chat-markdown';
import { preserveTimelineDisclosure } from '../composables/useTimelineScrollAnchoring';
import {
  Check,
  ChevronDown,
  ChevronRight,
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
  X,
} from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn/components/ui/button';
import { Input } from '@memoflow/ui-vue-shadcn/components/ui/input';
import type { LocalAgentRequestResponse } from '@memoflow/ai-contracts';
import AILocalRequestCard from './AILocalRequestCard.vue';
import AIMessageContent from './AIMessageContent.vue';
import AIUserMessageActions from './AIUserMessageActions.vue';
import AIUserMessageContent from './AIUserMessageContent.vue';
import AIActivityTimeline from './AIActivityTimeline.vue';
import {
  deriveChatTimelineRows,
  runTimingProjectionRevision,
  type ChatTimelineRow,
  type UserMessageTimelineRow,
} from '../composables/agentActivity';
import MemoFlowAiIcon from './MemoFlowAiIcon.vue';
import {
  getToolLocaleKey,
  type ChatAttachmentView,
  type ChatItem,
  type ChatToolApproval,
  type ChatNativeRequest,
  type ChatAskUserRequest,
  type ChatAskUserAnswer,
  type ChatAskUserQuestion,
  type WorkflowMode,
} from '../composables/types';
import { aiUiHost } from '../ai-ui-host';
import { useAIFormatters } from '../composables/useAIFormatters';
import { getGoalWorkflowInterruptionMessage } from '../composables/error';

const props = withDefaults(
  defineProps<{
    timeline: ChatItem[];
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
  for (const timer of askUserAdvanceTimers.values()) clearTimeout(timer);
  askUserAdvanceTimers.clear();
});

defineExpose({ viewport, openFind, closeFind });

const { t, te } = useI18n();

type AskUserDraft = {
  index: number;
  selections: Record<string, string | string[]>;
  freeText: Record<string, string>;
};

const askUserDrafts = reactive<Record<string, AskUserDraft>>({});
const askUserErrors = reactive<Record<string, string>>({});
const submittedAskUserAnswers = reactive<Record<string, ChatAskUserAnswer>>({});
const askUserAdvanceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const expandedAnsweredRequests = ref(new Set<string>());

/** Legacy cards carry one question; normalize so the card has a single flow. */
function askUserQuestions(request: ChatAskUserRequest): ChatAskUserQuestion[] {
  if (request.questions?.length) return request.questions;
  return [
    {
      header: 'Question 1',
      question: request.question,
      ...(request.options?.length ? { options: request.options } : {}),
      selectionMode: request.selectionMode ?? 'single_select',
    },
  ];
}

function ensureAskUserDraft(toolCallId: string): AskUserDraft {
  askUserDrafts[toolCallId] ??= { index: 0, selections: {}, freeText: {} };
  return askUserDrafts[toolCallId]!;
}

function askUserQuestionIndex(request: ChatAskUserRequest): number {
  const draft = askUserDrafts[request.toolCallId];
  const lastIndex = Math.max(askUserQuestions(request).length - 1, 0);
  return Math.min(Math.max(draft?.index ?? 0, 0), lastIndex);
}

function activeAskUserQuestion(request: ChatAskUserRequest): ChatAskUserQuestion | undefined {
  return askUserQuestions(request)[askUserQuestionIndex(request)];
}

function askUserFreeText(request: ChatAskUserRequest): string {
  const question = activeAskUserQuestion(request);
  if (!question) return '';
  return askUserDrafts[request.toolCallId]?.freeText[question.question] ?? '';
}

function setAskUserFreeText(request: ChatAskUserRequest, value: unknown) {
  const question = activeAskUserQuestion(request);
  if (!question) return;
  ensureAskUserDraft(request.toolCallId).freeText[question.question] =
    typeof value === 'string' ? value : '';
  if (typeof value === 'string' && value.trim()) delete askUserErrors[request.toolCallId];
}

/** T3 Code: a typed custom answer replaces selected options. */
function hasCustomAskUserAnswer(request: ChatAskUserRequest): boolean {
  return Boolean(askUserFreeText(request).trim());
}

function isAskUserOptionSelected(request: ChatAskUserRequest, label: string): boolean {
  const question = activeAskUserQuestion(request);
  if (!question || hasCustomAskUserAnswer(request)) return false;
  const answer = askUserDrafts[request.toolCallId]?.selections[question.question];
  return Array.isArray(answer) ? answer.includes(label) : answer === label;
}

function clearAskUserAdvanceTimer(toolCallId: string) {
  const timer = askUserAdvanceTimers.get(toolCallId);
  if (timer === undefined) return;
  clearTimeout(timer);
  askUserAdvanceTimers.delete(toolCallId);
}

function selectAskUserOption(request: ChatAskUserRequest, label: string) {
  if (request.status !== 'pending') return;
  const question = activeAskUserQuestion(request);
  if (!question) return;
  const draft = ensureAskUserDraft(request.toolCallId);
  if (question.selectionMode === 'multi_select') {
    const current = draft.selections[question.question];
    const selected = Array.isArray(current) ? current : [];
    draft.selections[question.question] = selected.includes(label)
      ? selected.filter((value) => value !== label)
      : [...selected, label];
    delete askUserErrors[request.toolCallId];
    return;
  }
  draft.selections[question.question] = label;
  delete askUserErrors[request.toolCallId];
  // A single question is answered by the click itself; several questions follow
  // T3's short optimistic pause before advancing to the next question.
  if (askUserQuestions(request).length === 1) {
    submitAskUser(request);
    return;
  }
  clearAskUserAdvanceTimer(request.toolCallId);
  askUserAdvanceTimers.set(
    request.toolCallId,
    setTimeout(() => {
      askUserAdvanceTimers.delete(request.toolCallId);
      if (request.status !== 'pending') return;
      advanceAskUser(request);
    }, 200),
  );
}

/** Multi-select, free text and optionless prompts need an explicit advance button. */
function askUserNeedsAdvance(request: ChatAskUserRequest): boolean {
  const question = activeAskUserQuestion(request);
  if (!question) return false;
  if (question.selectionMode === 'multi_select') return true;
  if (!question.options?.length) return true;
  return hasCustomAskUserAnswer(request);
}

function askUserAnswerValue(
  request: ChatAskUserRequest,
  question: ChatAskUserQuestion,
): string | string[] | undefined {
  const draft = askUserDrafts[request.toolCallId];
  const freeText = draft?.freeText[question.question]?.trim();
  if (freeText) return freeText;
  const selected = draft?.selections[question.question];
  if (Array.isArray(selected)) return selected.length ? [...selected] : undefined;
  return typeof selected === 'string' && selected ? selected : undefined;
}

function askUserAnswerText(request: ChatAskUserRequest, question: ChatAskUserQuestion): string {
  const answer = request.answers?.[question.question];
  const value =
    answer ??
    (askUserQuestions(request).length === 1
      ? submittedAskUserAnswers[request.toolCallId]
      : undefined);
  if (value === undefined) return '';
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'string') return value;
  const nested = value[question.question];
  return nested === undefined ? '' : Array.isArray(nested) ? nested.join(', ') : nested;
}

function isAnsweredExpanded(toolCallId: string): boolean {
  return expandedAnsweredRequests.value.has(toolCallId);
}

function toggleAnsweredExpanded(toolCallId: string) {
  const next = new Set(expandedAnsweredRequests.value);
  if (next.has(toolCallId)) next.delete(toolCallId);
  else next.add(toolCallId);
  expandedAnsweredRequests.value = next;
}

function advanceAskUser(request: ChatAskUserRequest) {
  const questions = askUserQuestions(request);
  const draft = ensureAskUserDraft(request.toolCallId);
  if (draft.index >= questions.length - 1) {
    submitAskUser(request);
    return;
  }
  draft.index += 1;
  delete askUserErrors[request.toolCallId];
}

function previousAskUserQuestion(request: ChatAskUserRequest) {
  if (request.status !== 'pending') return;
  const draft = ensureAskUserDraft(request.toolCallId);
  draft.index = Math.max(draft.index - 1, 0);
  delete askUserErrors[request.toolCallId];
}

/** Explicit advance: validates the active question, then moves or submits. */
function nextAskUser(request: ChatAskUserRequest) {
  if (request.status !== 'pending') return;
  clearAskUserAdvanceTimer(request.toolCallId);
  const question = activeAskUserQuestion(request);
  if (!question) return;
  if (askUserAnswerValue(request, question) === undefined) {
    askUserErrors[request.toolCallId] = t('aiAssistant.local.answerRequired');
    return;
  }
  advanceAskUser(request);
}

function submitAskUser(request: ChatAskUserRequest) {
  if (request.status !== 'pending') return;
  const questions = askUserQuestions(request);
  if (questions.length === 1) {
    const value = askUserAnswerValue(request, questions[0]!);
    if (value === undefined) {
      askUserErrors[request.toolCallId] = t('aiAssistant.local.answerRequired');
      return;
    }
    delete askUserErrors[request.toolCallId];
    submittedAskUserAnswers[request.toolCallId] = value;
    emit('ask-user-answer', request, value);
    return;
  }
  const answers: Record<string, string | string[]> = {};
  for (const [index, question] of questions.entries()) {
    const value = askUserAnswerValue(request, question);
    if (value === undefined) {
      ensureAskUserDraft(request.toolCallId).index = index;
      askUserErrors[request.toolCallId] = t('aiAssistant.local.answerRequired');
      return;
    }
    answers[question.question] = value;
  }
  delete askUserErrors[request.toolCallId];
  submittedAskUserAnswers[request.toolCallId] = answers;
  emit('ask-user-answer', request, answers);
}

const { getMessageStatusLabel, formatMessageTimestamp, formatMessageTimestampTooltip } =
  useAIFormatters();

/**
 * T3 Code's assistant meta row suppresses the completed badge and surfaces the
 * terminal status otherwise. MemoFlow maps those states onto its semantic tones
 * and reuses the B2 interrupted wording.
 */
function assistantStatus(row: {
  item: ChatItem;
}): { tone: 'destructive' | 'muted'; label: string } | null {
  switch (row.item.status) {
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
 * T3 Code renders image attachments as media, not as file chips. Only the live
 * turn carries `previewDataUrl`; persisted history has metadata alone.
 */
function rowImageAttachments(row: UserMessageTimelineRow): ChatAttachmentView[] {
  return (row.item.attachments ?? []).filter(
    (attachment) => attachment.mediaType.startsWith('image/') && Boolean(attachment.previewDataUrl),
  );
}

function rowFileAttachments(row: UserMessageTimelineRow): ChatAttachmentView[] {
  return (row.item.attachments ?? []).filter(
    (attachment) => !(attachment.mediaType.startsWith('image/') && attachment.previewDataUrl),
  );
}
const expandedTurnKeys = ref(new Set<string>());
const collapsedTurnKeys = ref(new Set<string>());
const expandedWorkGroupIds = ref(new Set<string>());
const collapsedWorkGroupIds = ref(new Set<string>());

function toggleTurn(turnKey: string, currentlyExpanded: boolean) {
  preserveTimelineDisclosure(viewport.value, () => {
    const nextExpanded = new Set(expandedTurnKeys.value);
    const nextCollapsed = new Set(collapsedTurnKeys.value);
    if (currentlyExpanded) {
      nextExpanded.delete(turnKey);
      nextCollapsed.add(turnKey);
    } else {
      nextCollapsed.delete(turnKey);
      nextExpanded.add(turnKey);
    }
    expandedTurnKeys.value = nextExpanded;
    collapsedTurnKeys.value = nextCollapsed;
  });
}

function toggleWorkGroup(groupId: string, currentlyExpanded: boolean) {
  preserveTimelineDisclosure(viewport.value, () => {
    const nextExpanded = new Set(expandedWorkGroupIds.value);
    const nextCollapsed = new Set(collapsedWorkGroupIds.value);
    if (currentlyExpanded) {
      nextExpanded.delete(groupId);
      nextCollapsed.add(groupId);
    } else {
      nextCollapsed.delete(groupId);
      nextExpanded.add(groupId);
    }
    expandedWorkGroupIds.value = nextExpanded;
    collapsedWorkGroupIds.value = nextCollapsed;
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
function activityRowSpacing(row: ChatTimelineRow): string {
  switch (row.kind) {
    case 'turn-fold':
    case 'turn-status':
    case 'approval':
      return 'mt-3 first:mt-0';
    case 'assistant-meta':
      return 'mt-1 first:mt-0';
    case 'system-divider':
      return 'my-4 first:mt-0';
    default:
      return 'mt-1.5 first:mt-0';
  }
}

// Search the expanded projection, independently of the reader's disclosure state.
const findOpen = ref(false);
const findQuery = ref('');
const findIndex = ref(0);
const findInput = ref<InstanceType<typeof Input> | null>(null);
const findExpandedTurns = ref(new Set<string>());
const findExpandedGroups = ref(new Set<string>());
const findEntries = computed<ThreadFindEntry[]>(() => {
  const base = deriveChatTimelineRows({ timeline: props.timeline });
  const turns = new Set(
    base.flatMap((row) => ('turnKey' in row && row.turnKey ? [row.turnKey] : [])),
  );
  const expanded = deriveChatTimelineRows({ timeline: props.timeline, expandedTurnKeys: turns });
  const groups = new Set(expanded.flatMap((row) => ('groupId' in row ? [row.groupId] : [])));
  const all = deriveChatTimelineRows({
    timeline: props.timeline,
    expandedTurnKeys: turns,
    expandedWorkGroupIds: groups,
  });
  return all.flatMap((row) => {
    let texts: string[] = [];
    if (row.kind === 'user-message') texts = [row.item.content];
    if (row.kind === 'assistant-message') {
      const scope = document.createElement('div');
      scope.setAttribute('data-thread-find-text', '');
      scope.innerHTML = renderChatMarkdown(row.item.content, {
        copyCode: '',
        copyTable: '',
        copied: '',
        details: '',
        showCode: '',
        showDiagram: '',
        mermaidError: '',
      });
      scope.querySelectorAll('button, svg, script, style').forEach((node) => node.remove());
      texts = [scope.textContent ?? ''];
    }
    if (row.kind === 'work')
      texts = row.groupedEntries.map((call) => {
        const key = `aiAssistant.chatPage.tools.capabilities.${call.name}`;
        return call.builtin && te(key) ? t(key) : call.name;
      });
    return texts.length
      ? [
          {
            rowId: row.id,
            turnKey: 'turnKey' in row ? row.turnKey : 'turn' in row ? row.turn.turnKey : null,
            groupId: 'groupId' in row ? row.groupId : null,
            texts,
          },
        ]
      : [];
  });
});
const findMatches = computed(() =>
  findOpen.value ? collectThreadFindMatches(findEntries.value, findQuery.value) : [],
);
let findGeneration = 0;
async function revealFind() {
  const generation = ++findGeneration;
  const match = findMatches.value[findIndex.value];
  findExpandedTurns.value = new Set(match?.turnKey ? [match.turnKey] : []);
  findExpandedGroups.value = new Set(match?.groupId ? [match.groupId] : []);
  await nextTick();
  if (generation !== findGeneration || !viewport.value || !findOpen.value) return;
  const el = viewport.value;
  paintThreadFindHighlights(el, findQuery.value, match?.rowId ?? null, match?.occurrence ?? 0);
  const row = Array.from(el.querySelectorAll<HTMLElement>('[data-scroll-row]')).find(
    (row) => row.dataset.scrollRow === match?.rowId,
  );
  if (row && match) {
    // Enter free reading before jumping, so streaming/resizes retain this hit.
    el.dispatchEvent(new Event('touchmove'));
    const range = collectRowFindRanges(row, findQuery.value, el.ownerDocument)[match.occurrence];
    for (const details of row.querySelectorAll('details')) details.open = true;
    const target = range?.getBoundingClientRect?.() ?? row.getBoundingClientRect();
    el.scrollTop += target.top - el.getBoundingClientRect().top - 64;
    el.dispatchEvent(new Event('scroll'));
  }
}
function stepFind(delta: number) {
  findIndex.value = stepThreadFindIndex(findIndex.value, findMatches.value.length, delta);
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
  findQuery.value = '';
  findExpandedTurns.value = new Set();
  findExpandedGroups.value = new Set();
  clearThreadFindHighlights();
}
function findKeydown(event: KeyboardEvent) {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
    // Only the mounted, visible conversation owns the shortcut.
    if (viewport.value?.closest('[style*="display: none"]')) return;
    event.preventDefault();
    openFind();
  } else if (event.key === 'Escape' && findOpen.value) {
    event.preventDefault();
    closeFind();
  }
}
let findObserver: MutationObserver | undefined;
onMounted(() => {
  window.addEventListener('keydown', findKeydown);
  findObserver = new MutationObserver(() => {
    if (!findOpen.value || !viewport.value) return;
    const match = findMatches.value[findIndex.value];
    paintThreadFindHighlights(
      viewport.value,
      findQuery.value,
      match?.rowId ?? null,
      match?.occurrence ?? 0,
    );
  });
  if (viewport.value)
    findObserver.observe(viewport.value, { childList: true, characterData: true, subtree: true });
});
onBeforeUnmount(() => {
  findObserver?.disconnect();
  window.removeEventListener('keydown', findKeydown);
  closeFind();
});
watch(() => props.conversationId, closeFind);
watch(
  [findQuery, findEntries],
  () => {
    findIndex.value = 0;
    void revealFind();
  },
  { flush: 'post' },
);

const timelineRows = computed(() => {
  void runTimingProjectionRevision.value;
  return deriveChatTimelineRows({
    timeline: props.timeline,
    expandedTurnKeys: new Set([...expandedTurnKeys.value, ...findExpandedTurns.value]),
    collapsedTurnKeys: new Set(
      [...collapsedTurnKeys.value].filter((key) => !findExpandedTurns.value.has(key)),
    ),
    expandedWorkGroupIds: new Set([...expandedWorkGroupIds.value, ...findExpandedGroups.value]),
    collapsedWorkGroupIds: new Set(
      [...collapsedWorkGroupIds.value].filter((key) => !findExpandedGroups.value.has(key)),
    ),
  });
});
</script>

<style>
::highlight(memoflow-thread-find) {
  background: #fde68a;
  color: #171717;
}
::highlight(memoflow-thread-find-active) {
  background: #fb923c;
  color: #171717;
}
</style>

<style scoped>
[data-testid='ai-message-panel'] {
  overflow-anchor: none;
}
</style>

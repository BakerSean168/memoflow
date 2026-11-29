<template>
  <Teleport
    :to="target || 'body'"
    :disabled="!target || request.status === 'answered' || request.status === 'expired'"
  >
    <section
      :class="
        request.status === 'answered'
          ? 'min-w-0 text-xs text-muted-foreground'
          : 'pointer-events-auto min-w-0 overflow-hidden rounded-xl border border-border bg-background shadow-lg'
      "
      :data-row-kind="request.status === 'answered' ? 'work' : undefined"
      :data-ask-user-status="request.status"
      data-testid="ai-ask-user-request"
    >
      <!-- T3 Code collapses answered questions into question + chosen answer rows. -->
      <template v-if="request.status === 'answered'">
        <Button
          :variant="null"
          :size="null"
          type="button"
          class="flex w-full min-w-0 justify-start whitespace-normal rounded-none font-normal items-start gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--surface-raised)/0.5)] [&_svg]:size-3.5"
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
        </Button>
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

      <div v-else class="flex items-center">
        <Button
          :variant="null"
          :size="null"
          type="button"
          class="flex w-full items-center justify-start gap-2 whitespace-normal rounded-none px-3 py-2 text-left text-xs font-normal text-muted-foreground [&_svg]:size-3.5"
          :aria-expanded="!collapsed"
          data-testid="ai-ask-user-toggle"
          @click="toggleCollapsed"
        >
          <ChevronRight v-if="collapsed" class="size-3.5" /><ChevronDown v-else class="size-3.5" />
          <span class="truncate"
            >{{ activeAskUserQuestion(request)?.header }} ·
            {{ activeAskUserQuestion(request)?.question }}</span
          >
        </Button>
        <Button
          :variant="null"
          :size="null"
          v-if="request.status === 'pending' || request.status === 'sending'"
          type="button"
          class="-me-1 -mt-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-3.5"
          :disabled="request.status !== 'pending'"
          :aria-label="t('aiAssistant.local.cancel')"
          :title="t('aiAssistant.local.cancel')"
          data-testid="ai-ask-user-cancel"
          @click="$emit('ask-user-cancel', request)"
        >
          <X class="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      <form
        v-if="request.status !== 'answered'"
        v-show="!collapsed"
        class="max-h-80 overflow-y-auto min-w-0 px-3 pt-2.5 pb-3"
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
            {{ askUserQuestionIndex(request) + 1 }}/{{ askUserQuestions(request).length }}
          </span>
          <span
            v-if="request.status !== 'pending'"
            class="shrink-0 text-xs text-muted-foreground"
            role="status"
          >
            {{ t(`aiAssistant.local.${request.status}`) }}
          </span>
        </div>
        <p class="mt-1 whitespace-pre-wrap break-words text-sm font-medium text-foreground">
          {{ activeAskUserQuestion(request)?.question }}
        </p>
        <p v-if="request.errorMessage" role="alert" class="mt-1.5 text-xs text-destructive">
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
          <div
            v-for="(option, optionIndex) in activeAskUserQuestion(request)?.options"
            :key="option.label"
          >
            <Button
              :variant="null"
              :size="null"
              type="button"
              :role="
                activeAskUserQuestion(request)?.selectionMode === 'multi_select'
                  ? 'checkbox'
                  : 'radio'
              "
              :aria-checked="isAskUserOptionSelected(request, option.label)"
              :disabled="request.status !== 'pending'"
              data-testid="ai-ask-user-option"
              class="group flex w-full justify-start whitespace-normal font-normal items-start gap-2.5 rounded-md py-1.5 ps-2 pe-2 text-left outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-primary/25 disabled:pointer-events-none disabled:opacity-50"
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
              <kbd v-if="optionIndex < 9" class="text-xs text-muted-foreground">{{
                optionIndex + 1
              }}</kbd>
            </Button>
            <AIMessageContent
              v-if="option.preview"
              :content="option.preview"
              class="ps-9 text-xs"
            />
          </div>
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
  </Teleport>
</template>
<script setup lang="ts">
import { onMounted, onBeforeUnmount, reactive, ref } from 'vue';
import { ChevronDown, ChevronRight, X } from '@lucide/vue';
import { Button, Input } from '@memoflow/ui-vue-shadcn';
import { useI18n } from 'vue-i18n';
import AIMessageContent from './AIMessageContent.vue';
import type {
  ChatAskUserRequest,
  ChatAskUserQuestion,
  ChatAskUserAnswer,
} from '../composables/types';
const props = withDefaults(
  defineProps<{ request: ChatAskUserRequest; target?: HTMLElement | null; active?: boolean }>(),
  { active: true },
);
const emit = defineEmits<{
  'ask-user-answer': [request: ChatAskUserRequest, answer: ChatAskUserAnswer];
  'ask-user-cancel': [request: ChatAskUserRequest];
}>();
const { t } = useI18n();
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
  clearAskUserAdvanceTimer(request.toolCallId);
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
  clearAskUserAdvanceTimer(request.toolCallId);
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

const collapsed = ref(false);
function toggleCollapsed() {
  collapsed.value = !collapsed.value;
  clearAskUserAdvanceTimer(props.request.toolCallId);
}
function onDigit(event: KeyboardEvent) {
  if (
    event.defaultPrevented ||
    event.repeat ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    collapsed.value ||
    props.request.status !== 'pending' ||
    !props.active
  )
    return;
  const target = event.target;
  if (
    target instanceof Element &&
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="combobox"]',
    )
  )
    return;
  if (!/^[1-9]$/.test(event.key)) return;
  const option = activeAskUserQuestion(props.request)?.options?.[Number(event.key) - 1];
  if (!option) return;
  event.preventDefault();
  selectAskUserOption(props.request, option.label);
}
onMounted(() => document.addEventListener('keydown', onDigit));
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onDigit);
  for (const timer of askUserAdvanceTimers.values()) clearTimeout(timer);
});
</script>

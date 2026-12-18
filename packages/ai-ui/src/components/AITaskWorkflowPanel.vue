<template>
  <section
    v-if="toolMode === 'task-create' && ownerDraftTools"
    data-testid="task-owner-drafts"
    class="space-y-4 rounded-3xl border bg-card p-5"
  >
    <Button :disabled="ownerBusy" @click="refreshOwnerDrafts">{{ t('common.refresh') }}</Button>
    <p v-if="ownerError" role="alert">{{ ownerError }}</p>
    <article v-for="draft in ownerDrafts" :key="draft.draftId" data-testid="task-owner-draft">
      <h2>{{ draft.input.plan.title }}</h2>
      <span>rev {{ draft.revision }}</span>
      <Button
        :disabled="ownerBusy"
        data-testid="task-owner-apply"
        @click="mutateOwnerDraft('task_draft_apply', draft)"
        >{{ t('aiAssistant.dialogs.automation.confirm') }}</Button
      >
      <Button
        :disabled="ownerBusy"
        data-testid="task-owner-discard"
        @click="mutateOwnerDraft('task_draft_discard', draft)"
        >{{ t('common.cancel') }}</Button
      >
    </article>
    <output v-if="ownerReceipt" data-testid="task-owner-receipt">{{
      JSON.stringify(ownerReceipt)
    }}</output>
  </section>
  <section
    v-if="toolMode === 'task-create' && taskWorkflowRun"
    class="space-y-4 rounded-3xl border bg-card p-5"
    data-testid="task-workflow-panel"
  >
    <div class="space-y-2">
      <p class="text-[11px] uppercase tracking-[0.18em] text-muted-foreground">
        {{ t('aiAssistant.chatPage.workflow.taskAwaitingApprovalHint') }}
      </p>
      <div class="flex flex-wrap gap-2">
        <span class="rounded-full border bg-muted px-3 py-1 text-xs text-muted-foreground">{{
          t('aiAssistant.chatPage.workflow.status.' + taskWorkflowRun.status)
        }}</span>
        <AIRuntimeUsageBadge :usage="taskWorkflowRun.usage" />
        <span
          v-if="reviewDraft"
          class="rounded-full border bg-muted px-3 py-1 text-xs text-muted-foreground"
          data-testid="task-workflow-revision"
          >rev {{ reviewDraft.revision }}</span
        >
      </div>
      <h2 v-if="reviewDraft" class="text-lg font-semibold text-foreground">
        {{ reviewDraft.task.title }}
      </h2>
      <p v-if="reviewDraft" class="text-sm text-muted-foreground">
        {{ scheduleKindLabel(reviewDraft.task.schedule.kind) }}
      </p>
      <p v-if="reviewDraft" class="whitespace-pre-wrap text-sm leading-6 text-muted-foreground">
        {{ reviewDraft.rationale }}
      </p>
    </div>
    <div
      v-if="taskWorkflowRun.suspension?.type === 'clarification_required'"
      class="space-y-3"
      data-testid="task-workflow-clarification"
    >
      <p
        v-for="(question, index) in taskWorkflowRun.suspension.questions"
        :key="index"
        class="text-sm leading-6 text-muted-foreground"
      >
        {{ index + 1 }}. {{ question }}
      </p>
      <Button :disabled="busy" variant="outline" @click="$emit('cancel')">{{
        t('common.cancel')
      }}</Button>
    </div>
    <div v-if="reviewDraft?.warnings.length" class="space-y-2">
      <p class="text-[11px] uppercase tracking-[0.18em] text-muted-foreground">
        {{ t('aiAssistant.dialogs.agent.warnings') }}
      </p>
      <div
        v-for="warning in reviewDraft.warnings"
        :key="warning"
        class="rounded-2xl border bg-muted/20 p-4 text-sm text-muted-foreground"
      >
        {{ warning }}
      </div>
    </div>
    <div
      v-if="taskWorkflowRun.suspension?.type === 'recovery_required'"
      class="space-y-2"
      data-testid="task-workflow-recovery"
    >
      <p class="text-sm text-muted-foreground">
        {{
          taskWorkflowRun.suspension.retryable
            ? t('aiAssistant.dialogs.automation.recoveryRetryReady')
            : t('aiAssistant.errors.workflowExecutionFailed')
        }}
      </p>
      <p
        v-for="(failure, index) in taskWorkflowRun.suspension.failures"
        :key="`${failure.operation}-${failure.code}-${index}`"
        class="text-sm text-destructive"
        :title="failureDiagnostic(failure)"
      >
        {{ publicFailureMessage(failure) }}
      </p>
      <div class="flex flex-wrap gap-2">
        <Button
          v-if="canRetryExecution"
          variant="outline"
          :disabled="busy"
          data-testid="task-agent-retry-execution"
          @click="$emit('retry')"
        >
          {{ t('aiAssistant.dialogs.agent.retry') }}
        </Button>
        <Button
          v-if="canAcceptPartialExecution"
          variant="outline"
          :disabled="busy"
          data-testid="task-agent-accept-partial"
          @click="$emit('accept-partial')"
        >
          {{ t('aiAssistant.chatPage.workflow.keepCompletedChanges') }}
        </Button>
        <Button
          v-if="canCancelRemainingExecution"
          variant="ghost"
          :disabled="busy"
          data-testid="task-agent-cancel-remaining"
          @click="$emit('cancel-remaining')"
        >
          {{ t('aiAssistant.chatPage.workflow.cancelRemaining') }}
        </Button>
      </div>
    </div>
    <div
      v-if="taskWorkflowRun.status === 'completed' && taskWorkflowRun.result"
      class="space-y-2"
      data-testid="task-workflow-result"
    >
      <p class="text-sm text-muted-foreground">
        {{ executionOutcomeLabel(taskWorkflowRun.result.status) }}
      </p>
      <p class="text-sm text-muted-foreground">
        {{
          t(
            'aiAssistant.chatPage.workflow.taskCount',
            { count: createdTaskCount },
            createdTaskCount,
          )
        }}
      </p>
    </div>
    <div v-if="taskWorkflowRun.status === 'suspended' && reviewDraft" class="flex gap-2">
      <Button :disabled="busy" data-testid="task-agent-confirm-run" @click="$emit('confirm')">{{
        t('aiAssistant.dialogs.automation.confirm')
      }}</Button>
      <Button
        :disabled="busy || ownerAttemptPending || ownerSubmitted"
        variant="outline"
        data-testid="task-agent-cancel-run"
        @click="$emit('cancel')"
        >{{ t('common.cancel') }}</Button
      >
      <Button
        :disabled="busy || ownerAttemptPending || ownerSubmitted"
        variant="ghost"
        data-testid="task-open-native-review"
        @click="$emit('open-native-review')"
        >{{ t('common.edit') }}</Button
      >
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import { useI18n } from 'vue-i18n';
import type { AIWorkflowExecutionFailure, AIWorkflowRunView } from '@memoflow/ai-contracts';
import type { WorkflowMode } from '../composables/types';
import AIRuntimeUsageBadge from './AIRuntimeUsageBadge.vue';
import { getAIWorkflowFailureMessage } from '../composables/error';

const { t } = useI18n();
const publicFailureMessage = (failure: AIWorkflowExecutionFailure) =>
  getAIWorkflowFailureMessage(failure, t);
/** Raw operation/code stay diagnosable in the tooltip, never as the headline. */
const failureDiagnostic = (failure: AIWorkflowExecutionFailure) =>
  `${failure.operation} · ${failure.code}`;
function scheduleKindLabel(kind: 'OneTime' | 'Recurring'): string {
  return t(
    `aiAssistant.chatPage.workflow.taskScheduleKind.${kind === 'OneTime' ? 'oneTime' : 'recurring'}`,
  );
}
function executionOutcomeLabel(status: 'success' | 'partial' | 'failed'): string {
  return t(`aiAssistant.dialogs.automation.outcomeLabels.${status}`);
}
const props = defineProps<{
  ownerDraftTools?: (
    name: 'task_draft_list' | 'task_draft_apply' | 'task_draft_discard',
    input: Record<string, unknown>,
  ) => Promise<unknown>;
  toolMode: WorkflowMode;
  taskWorkflowRun: Extract<AIWorkflowRunView, { kind: 'task.create' }> | null;
  busy?: boolean;
  ownerAttemptPending?: boolean;
  ownerSubmitted?: boolean;
  canRetryExecution?: boolean;
  canAcceptPartialExecution?: boolean;
  canCancelRemainingExecution?: boolean;
}>();
defineEmits<{
  confirm: [];
  cancel: [];
  retry: [];
  'accept-partial': [];
  'cancel-remaining': [];
  'open-native-review': [];
}>();
const reviewDraft = computed(() =>
  props.taskWorkflowRun?.suspension?.type === 'task_draft_review'
    ? props.taskWorkflowRun.suspension.draft
    : null,
);
type OwnerDraft = { draftId: string; revision: number; input: { plan: { title: string } } };
const ownerDrafts = ref<OwnerDraft[]>([]);
const ownerBusy = ref(false);
const ownerError = ref('');
const ownerReceipt = ref<unknown>(null);
async function refreshOwnerDrafts() {
  if (!props.ownerDraftTools || ownerBusy.value) return;
  const tools = props.ownerDraftTools;
  ownerBusy.value = true;
  ownerError.value = '';
  try {
    const result = (await tools('task_draft_list', {})) as { drafts: OwnerDraft[] };
    if (tools === props.ownerDraftTools) ownerDrafts.value = result.drafts;
  } catch (error) {
    if (tools === props.ownerDraftTools) ownerError.value = String(error);
  } finally {
    if (tools === props.ownerDraftTools) ownerBusy.value = false;
  }
}
async function mutateOwnerDraft(
  name: 'task_draft_apply' | 'task_draft_discard',
  draft: OwnerDraft,
) {
  if (!props.ownerDraftTools || ownerBusy.value) return;
  const tools = props.ownerDraftTools;
  ownerBusy.value = true;
  ownerError.value = '';
  try {
    const result = await tools(name, {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
    });
    if (tools === props.ownerDraftTools && name === 'task_draft_apply') ownerReceipt.value = result;
  } catch (error) {
    if (tools === props.ownerDraftTools) ownerError.value = String(error);
  } finally {
    if (tools === props.ownerDraftTools) ownerBusy.value = false;
  }
  if (tools === props.ownerDraftTools) await refreshOwnerDrafts();
}
watch(
  [() => props.toolMode, () => props.ownerDraftTools],
  () => {
    ownerBusy.value = false;
    ownerError.value = '';
    ownerDrafts.value = [];
    ownerReceipt.value = null;
    if (props.toolMode === 'task-create' && props.ownerDraftTools) void refreshOwnerDrafts();
  },
  { immediate: true },
);
const createdTaskCount = computed(() =>
  props.taskWorkflowRun?.result ? Object.keys(props.taskWorkflowRun.result.referenceMap).length : 0,
);
</script>

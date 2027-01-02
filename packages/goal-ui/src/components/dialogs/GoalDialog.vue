<template>
  <GoalFormFrame
    :open="open"
    :presentation="presentation"
    :close-disabled="interactionBusy"
    @update:open="setOpen"
  >
    <template #title>
      {{ mode === 'edit' ? t('goal.dialog.editGoal') : t('goal.dialog.createGoal') }}
    </template>
    <template #actions>
      <Button
        v-if="mode === 'create'"
        type="button"
        variant="ghost"
        size="sm"
        :disabled="fieldsBusy"
        data-testid="goal-create-with-ai"
        @click="emit('create-with-ai')"
      >
        <Sparkles class="mr-1 h-4 w-4" />
        {{ t('goal.dialog.createWithAI') }}
      </Button>
    </template>

    <form
      id="goal-form"
      data-testid="goal-form"
      class="flex min-h-full flex-col gap-6"
      @submit.prevent="save"
    >
      <div
        id="goal-ai-permission-notice"
        data-testid="goal-ai-permission-notice"
        class="contents"
      />
      <section
        class="space-y-4 border-b border-[hsl(var(--border-subtle))] pb-5"
        data-testid="goal-identity-section"
      >
        <div>
          <Label for="goal-name" class="sr-only">{{ t('goal.dialog.goalTitle') }}</Label>
          <ProductAutoTextarea
            id="goal-name"
            ref="nameInput"
            v-model="draft.name"
            :disabled="fieldsBusy"
            :max-length="80"
            :rows="1"
            data-testid="goal-name-input"
            class="min-h-10 text-xl font-semibold leading-tight text-foreground sm:text-2xl"
            :placeholder="t('goal.dialog.goalTitlePlaceholder')"
            :aria-describedby="nameError ? 'goal-name-limit-feedback' : undefined"
            :aria-invalid="Boolean(nameError)"
            @blur="nameTouched = true"
            @limit-exceeded="nameLimitFeedback.show()"
          />
          <ProductInlineValidation
            id="goal-name-limit-feedback"
            test-id="goal-name-limit-error"
            :visible="Boolean(nameError)"
            :message="nameError"
          />
        </div>

        <div>
          <Label for="goal-summary" class="sr-only">{{ t('goal.dialog.summary') }}</Label>
          <ProductAutoTextarea
            id="goal-summary"
            ref="summaryInput"
            v-model="draft.summary"
            :disabled="fieldsBusy"
            :max-length="255"
            :rows="1"
            data-testid="goal-summary-input"
            class="min-h-8 text-sm leading-5 text-muted-foreground"
            :placeholder="t('goal.dialog.summaryPlaceholder')"
            :aria-describedby="
              summaryLimitFeedback.visible.value ? 'goal-summary-limit-feedback' : undefined
            "
            :aria-invalid="summaryLimitFeedback.visible.value || undefined"
            @limit-exceeded="summaryLimitFeedback.show()"
          />
          <ProductInlineValidation
            id="goal-summary-limit-feedback"
            test-id="goal-summary-limit-error"
            :visible="summaryLimitFeedback.visible.value"
            :message="t('goal.dialog.summaryLimitExceeded')"
          />
        </div>

        <div class="flex flex-wrap items-center gap-2" data-testid="goal-property-chips">
          <GoalStatusPicker
            v-model="draft.status"
            :base-status="persistedStatus"
            :disabled="fieldsBusy"
          />
          <GoalTimeframePicker
            v-model="draft.start"
            :disabled="fieldsBusy"
            :label="t('goal.dialog.startDate')"
            test-id="goal-start-chip"
            :aria-label="t('goal.dialog.startDate')"
            :placeholder="t('goal.dialog.startDate')"
            :max-start-boundary="draft.target ? goalTimeframeEndBoundary(draft.target) : undefined"
            :constraint-text="t('goal.dialog.startAfterTarget')"
          />

          <GoalTimeframePicker
            v-model="draft.target"
            :disabled="fieldsBusy"
            test-id="goal-target-chip"
            :aria-label="t('goal.dialog.target')"
            :placeholder="t('goal.dialog.target')"
            :min-end-boundary="draft.start ? goalTimeframeStartBoundary(draft.start) : undefined"
            :constraint-text="t('goal.dialog.targetBeforeStart')"
          />

          <LabelPicker
            v-model="draft.labelIds"
            :options="labelOptions"
            :disabled="labelsLoading || fieldsBusy"
            :placeholder="t('goal.dialog.labels')"
            :search-placeholder="t('goal.list.searchLabels')"
            :empty-text="t('goal.list.noLabels')"
            :create-label="t('goal.dialog.createLabel')"
            :aria-label="t('goal.dialog.labels')"
            compact
            @create="createAndSelectLabel"
          />

          <GoalReminderChip
            v-if="mode === 'edit'"
            v-model="draft.reminderConfig"
            :disabled="fieldsBusy"
            :start="draft.start"
            :target="draft.target"
          />

          <Popover>
            <PopoverTrigger as-child>
              <ProductPropertyChip data-testid="goal-notes-chip">
                <template #icon><NotebookText class="h-3.5 w-3.5" /></template>
                {{ t('goal.dialog.notes') }}
              </ProductPropertyChip>
            </PopoverTrigger>
            <PopoverContent align="start" class="w-72 space-y-3 p-3">
              <p class="text-sm text-muted-foreground">{{ t('goal.dialog.notesHint') }}</p>
              <Button
                v-if="mode === 'edit' && goal"
                type="button"
                variant="outline"
                size="sm"
                :disabled="fieldsBusy"
                data-testid="goal-notes-open-knowledge"
                @click="emit('open-knowledge', String(goal.id))"
              >
                {{ t('goal.dialog.openKnowledge') }}
              </Button>
              <Button
                v-else
                type="button"
                variant="outline"
                size="sm"
                :disabled="fieldsBusy"
                data-testid="goal-notes-create-with-ai"
                @click="emit('create-with-ai')"
              >
                <Sparkles class="mr-1 h-4 w-4" />
                {{ t('goal.dialog.createWithAI') }}
              </Button>
            </PopoverContent>
          </Popover>
        </div>

        <ProductInlineValidation
          test-id="goal-submit-error"
          :visible="Boolean(formError || labelCreateError)"
          :message="formError || labelCreateError || ''"
        />
      </section>

      <section class="space-y-2" data-testid="goal-description-section">
        <Label for="goal-description" class="sr-only">{{ t('goal.dialog.description') }}</Label>
        <ProductAutoTextarea
          id="goal-description"
          ref="descriptionInput"
          v-model="draft.description"
          :disabled="fieldsBusy"
          :max-length="10000"
          :rows="5"
          data-testid="goal-description-input"
          class="min-h-32 text-sm leading-6 text-foreground/90"
          :placeholder="t('goal.dialog.descriptionLongPlaceholder')"
          :aria-describedby="
            descriptionLimitFeedback.visible.value ? 'goal-description-limit-feedback' : undefined
          "
          :aria-invalid="descriptionLimitFeedback.visible.value || undefined"
          @limit-exceeded="descriptionLimitFeedback.show()"
        />
        <ProductInlineValidation
          id="goal-description-limit-feedback"
          test-id="goal-description-limit-error"
          :visible="descriptionLimitFeedback.visible.value"
          :message="t('goal.dialog.descriptionLimitExceeded')"
        />
      </section>

      <div
        v-if="checkpointMessage"
        class="text-xs text-muted-foreground"
        role="status"
        :aria-live="
          ['conflict', 'unavailable', 'pending', 'workflow'].includes(checkpoint.status.value)
            ? 'polite'
            : 'off'
        "
        data-testid="goal-draft-checkpoint-status"
      >
        <p>{{ checkpointMessage }}</p>
        <Button
          v-if="checkpoint.status.value === 'conflict' || checkpoint.status.value === 'unavailable'"
          type="button"
          size="sm"
          variant="ghost"
          @click="reloadCheckpoint"
        >
          {{ t('goal.dialog.checkpointReload') }}
        </Button>
        <Button
          v-if="checkpoint.status.value === 'pending' || checkpoint.status.value === 'workflow'"
          type="button"
          size="sm"
          variant="ghost"
          @click="checkCheckpoint()"
        >
          {{ t('goal.dialog.checkpointCheck') }}
        </Button>
        <Button
          v-if="checkpoint.status.value === 'pending' && !checkpoint.content.value?.workflowRunId"
          type="button"
          size="sm"
          variant="ghost"
          :disabled="submitting || isSaving"
          @click="saveOwner()"
        >
          {{ t('goal.dialog.checkpointRetrySave') }}
        </Button>
      </div>

      <GoalKeyResultDraftEditor
        :key="mode"
        v-model="draft.keyResults"
        class="mt-auto"
        :disabled="fieldsBusy"
        :goal-start="draft.start"
        :goal-target="draft.target"
        @editing-change="krEditorOpen = $event"
      />
    </form>

    <template #footer>
      <Button
        type="submit"
        form="goal-form"
        data-testid="save-goal-button"
        :disabled="
          !draft.name.trim() ||
          interactionBusy ||
          checkpoint.blocked.value ||
          checkpoint.status.value === 'unavailable' ||
          krEditorOpen
        "
      >
        {{ mode === 'edit' ? t('goal.dialog.saveChanges') : t('goal.dialog.createGoal') }}
      </Button>
    </template>
  </GoalFormFrame>
</template>

<script setup lang="ts">
import { useGoalUiHost } from '../../goal-ui-host';
import { useGoalNativeEditSession } from '../../composables/useGoalNativeEditSession';
import { NotebookText, Sparkles } from '@lucide/vue';
import {
  goalTimeframeEndBoundary,
  goalTimeframeStartBoundary,
  type GoalClientDTO,
} from '@memoflow/goal-contracts';
import type { GoalNativeEditSession } from '@memoflow/goal-client';
import { Button, Label, Popover, PopoverContent, PopoverTrigger } from '@memoflow/ui-vue-shadcn';
import GoalFormFrame from './GoalFormFrame.vue';
import GoalReminderChip from '../GoalReminderChip.vue';
import GoalTimeframePicker from '../GoalTimeframePicker.vue';
import GoalStatusPicker from '../GoalStatusPicker.vue';
import GoalKeyResultDraftEditor from '../GoalKeyResultDraftEditor.vue';
const {
  components: { LabelPicker, ProductAutoTextarea, ProductPropertyChip, ProductInlineValidation },
} = useGoalUiHost();
const props = withDefaults(
  defineProps<{
    open: boolean;
    mode?: 'create' | 'edit';
    goal?: GoalClientDTO | null;
    presentation?: 'dialog' | 'panel';
  }>(),
  { mode: 'create', goal: null, presentation: 'dialog' },
);
const emit = defineEmits<{
  'session-change': [session: GoalNativeEditSession | null];
  'update:open': [boolean];
  created: [GoalClientDTO];
  updated: [GoalClientDTO];
  'dirty-change': [boolean];
  'busy-change': [boolean];
  'create-with-ai': [];
  'open-knowledge': [goalId: string];
}>();

const {
  t,
  draft,
  interactionBusy,
  fieldsBusy,
  nameInput,
  summaryInput,
  descriptionInput,
  nameTouched,
  nameError,
  nameLimitFeedback,
  summaryLimitFeedback,
  descriptionLimitFeedback,
  persistedStatus,
  labelOptions,
  labelsLoading,
  createAndSelectLabel,
  formError,
  labelCreateError,
  checkpointMessage,
  checkpoint,
  reloadCheckpoint,
  checkCheckpoint,
  submitting,
  isSaving,
  saveOwner,
  krEditorOpen,
  setOpen,
  save,
} = useGoalNativeEditSession(props, emit);
</script>

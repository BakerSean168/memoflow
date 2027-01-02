<template>
  <article
    class="space-y-4 border-b border-[hsl(var(--border-subtle))] pb-5"
    data-testid="task-plan-overview"
  >
    <ProductEntityIdentity data-testid="task-detail-identity">
      <ProductAutoTextarea
        v-model="titleDraftModel"
        :max-length="120"
        :rows="1"
        data-testid="task-detail-title"
        class="-mx-1 min-h-9 rounded-md px-1 text-2xl font-semibold leading-tight tracking-tight transition-colors hover:bg-[hsl(var(--hover)/0.62)] focus-visible:bg-[hsl(var(--selected)/0.72)]"
        :placeholder="t('task.basicInfo.titlePlaceholder')"
        :disabled="state.isSaving || !!state.viewModel.isArchived"
        @blur="emit('save-title')"
        @keydown.enter.exact.prevent="emit('commit-title', $event)"
        @keydown.esc.prevent="emit('reset-drafts')"
      />
    </ProductEntityIdentity>

    <div class="space-y-0.5" data-testid="task-detail-metadata">
      <ProductMetadataRow :label="t('task.detail.properties')" data-testid="task-properties-row">
        <TaskDetailPropertyChips
          :state="state"
          @pause="emit('pause')"
          @activate="emit('activate')"
          @abandon="emit('abandon')"
          @set-property-open="(property, open) => emit('set-property-open', property, open)"
          @save-inline-plan="emit('save-inline-plan', $event)"
          @save-importance="emit('save-importance', $event)"
          @quick-bind-goal="emit('quick-bind-goal', $event)"
          @open-goal-editor="emit('open-goal-editor')"
          @toggle-label="emit('toggle-label', $event)"
          @open-labels-editor="emit('open-labels-editor')"
          @save-reminder-config="emit('save-reminder-config', $event)"
          @open-custom-reminder="emit('open-custom-reminder')"
          @open-reminder-editor="emit('open-reminder-editor')"
        />
      </ProductMetadataRow>

      <ProductMetadataRow
        v-if="state.viewModel.goalBinding || state.showGoalEditor"
        :label="t('task.detail.linkedGoal')"
        data-testid="task-goal-row"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-1.5">
          <ProductPropertyChip
            v-if="state.goalContextAvailable"
            data-testid="task-goal-owner-navigation"
            :aria-label="t('task.detail.openLinkedGoal', { name: state.goalContextText })"
            @click="emit('open-goal-context')"
          >
            <template #icon><ArrowUpRight class="h-3.5 w-3.5" /></template>
            {{ state.goalContextText }}
          </ProductPropertyChip>
          <Badge
            v-else-if="state.viewModel.goalBinding"
            variant="secondary"
            class="h-7 max-w-64 rounded-full px-2 font-normal"
          >
            <span class="truncate">{{ state.goalContextText }}</span>
          </Badge>
          <Badge
            v-if="state.goalContextKeyResultName"
            variant="outline"
            class="h-7 max-w-64 rounded-full border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised)/0.46)] px-2 font-normal"
          >
            <span class="truncate">{{ state.goalContextKeyResultName }}</span>
          </Badge>

          <span
            v-if="state.goalBindingIsLinkOnly"
            class="text-xs text-muted-foreground"
            data-testid="task-detail-goal-link-only"
            :title="t('task.krLinks.linkOnlyHint')"
            >{{ t('task.krLinks.linkOnlySummary') }}</span
          >

          <Popover
            :open="state.activeProperty === 'goal'"
            @update:open="emit('set-property-open', 'goal', $event)"
          >
            <PopoverTrigger as-child>
              <ProductPropertyChip
                :active="state.activeProperty === 'goal'"
                :disabled="state.isSaving || !!state.viewModel.isArchived"
                data-testid="task-detail-goal-chip"
              >
                <template #icon><Target class="h-3.5 w-3.5" /></template>
                {{ t('task.detail.editGoalBinding') }}
              </ProductPropertyChip>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              class="max-h-[70vh] w-[500px] max-w-[calc(100vw-2rem)] overflow-y-auto scrollbar-gutter-stable rounded-xl p-3"
            >
              <KeyResultLinksSection
                :model-value="state.viewModel"
                :goals="state.goalOptions"
                :key-results-by-goal="state.keyResultsByGoal"
                :loading-goals="state.loadingGoals"
                :loading-key-results="state.loadingKeyResults"
                :key-result-errors-by-goal="state.keyResultErrorsByGoal"
                :on-request-key-results="state.requestKeyResults"
                @update:model-value="emit('save-inline-plan', $event)"
              />
            </PopoverContent>
          </Popover>
        </div>
      </ProductMetadataRow>

      <ProductMetadataRow
        v-if="state.labelIds.length || state.showLabelsEditor"
        :label="t('task.metadata.labels')"
        data-testid="task-labels-row"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-1.5">
          <Popover
            :open="state.labelsPopoverOpen"
            @update:open="emit('labels-popover-open', $event)"
          >
            <PopoverTrigger as-child>
              <ProductPropertyChip
                data-testid="task-detail-labels-chip"
                :active="state.labelsPopoverOpen"
                :disabled="state.labelsLoading || state.isSaving || !!state.viewModel.isArchived"
              >
                <template #icon><Tag class="h-3.5 w-3.5" /></template>
                <template v-if="state.viewModel.labels?.length">
                  <span v-for="(label, index) in state.viewModel.labels" :key="label.id">
                    <span
                      v-if="label.color"
                      class="mr-1.5 inline-block h-2 w-2 rounded-full border border-[hsl(var(--border-subtle))]"
                      :style="{ backgroundColor: label.color }"
                      aria-hidden="true"
                    />
                    {{ label.name }}{{ index < state.viewModel.labels.length - 1 ? ', ' : '' }}
                  </span>
                </template>
                <template v-else>{{ t('task.metadata.labels') }}</template>
              </ProductPropertyChip>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              class="w-80 max-w-[calc(100vw-2rem)] p-0"
              @keydown.esc.capture.stop.prevent="emit('labels-popover-open', false)"
            >
              <LabelCommandPanel
                :model-value="state.labelIds"
                :options="state.labelOptions"
                :disabled="state.labelsLoading || state.isSaving || !!state.viewModel.isArchived"
                allow-create
                :search-placeholder="t('task.metadata.searchLabels')"
                :empty-text="t('task.metadata.noLabels')"
                :create-label="t('task.metadata.createLabel')"
                @update:model-value="emit('save-label-ids', $event)"
                @create="emit('create-and-select-label', $event)"
              />
            </PopoverContent>
          </Popover>
        </div>
      </ProductMetadataRow>

      <ProductMetadataRow
        v-if="state.reminderTriggers.length || state.showReminderEditor"
        :label="t('task.detail.reminders')"
        data-testid="task-reminders-row"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-1.5">
          <Popover
            :open="state.activeProperty === 'reminder'"
            @update:open="emit('set-property-open', 'reminder', $event)"
          >
            <PopoverTrigger as-child>
              <ProductPropertyChip
                :active="state.activeProperty === 'reminder'"
                :disabled="state.isSaving || !!state.viewModel.isArchived"
                data-testid="task-detail-reminder-chip"
              >
                <template #icon><Bell class="h-3.5 w-3.5" /></template>
                {{ reminderChipLabel }}
              </ProductPropertyChip>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              class="max-h-[70vh] w-[560px] max-w-[calc(100vw-2rem)] overflow-y-auto scrollbar-gutter-stable rounded-xl p-3"
            >
              <ReminderSection
                :model-value="state.viewModel"
                @update:model-value="emit('save-inline-plan', $event)"
              />
            </PopoverContent>
          </Popover>
        </div>
      </ProductMetadataRow>
    </div>

    <p v-if="state.labelCreateError" role="alert" class="text-xs text-destructive">
      {{ state.labelCreateError }}
    </p>
  </article>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { ArrowUpRight, Bell, Tag, Target } from '@lucide/vue';
import { Badge, Popover, PopoverContent, PopoverTrigger } from '@memoflow/ui-vue-shadcn';
import type { TaskReminderConfigDTO } from '@memoflow/task-contracts';
import type { ImportanceLevel } from '@memoflow/shared-primitives';
import TaskDetailPropertyChips from './TaskDetailPropertyChips.vue';
import KeyResultLinksSection from '../TaskPlanForm/sections/KeyResultLinksSection.vue';
import ReminderSection from '../TaskPlanForm/sections/ReminderSection.vue';
import type { TaskDetailPropertyEditor } from '../../composables/useTaskDetailEditors';
import type { TaskDetailOverviewState } from './types';
import type { TaskPlanViewModel } from '../types';
import { useTaskUiHost } from '../../task-ui-host';
import { formatReminderTriggerLabel } from '../../utils/task-detail-presentation';

const taskHost = useTaskUiHost();

const ProductEntityIdentity = taskHost.components['ProductEntityIdentity'];
const ProductAutoTextarea = taskHost.components['ProductAutoTextarea'];
const ProductMetadataRow = taskHost.components['ProductMetadataRow'];
const ProductPropertyChip = taskHost.components['ProductPropertyChip'];
const LabelCommandPanel = taskHost.components['LabelCommandPanel'];

const props = defineProps<{ state: TaskDetailOverviewState }>();
const titleDraftModel = defineModel<string>('titleDraft', { required: true });

const emit = defineEmits<{
  'save-title': [];
  'commit-title': [event: KeyboardEvent];
  'reset-drafts': [];
  pause: [];
  activate: [];
  abandon: [];
  'set-property-open': [property: TaskDetailPropertyEditor, open: boolean];
  'save-inline-plan': [vm: TaskPlanViewModel];
  'save-importance': [value: ImportanceLevel];
  'quick-bind-goal': [goalId: string];
  'open-goal-editor': [];
  'open-goal-context': [];
  'toggle-label': [labelId: string];
  'open-labels-editor': [];
  'labels-popover-open': [open: boolean];
  'save-label-ids': [ids: string[]];
  'create-and-select-label': [name: string];
  'save-reminder-config': [value: TaskReminderConfigDTO | null];
  'open-custom-reminder': [];
  'open-reminder-editor': [];
}>();

const { t } = useI18n();

const reminderChipLabel = computed(
  () =>
    props.state.reminderTriggers
      .map((trigger) => formatReminderTriggerLabel(t, trigger, taskHost))
      .join(', ') || t('task.detail.reminders'),
);
</script>

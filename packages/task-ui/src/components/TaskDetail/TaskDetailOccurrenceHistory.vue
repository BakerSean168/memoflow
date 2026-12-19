<template>
  <section aria-labelledby="task-occurrence-history-heading" data-testid="task-detail-occurrences">
    <div class="mb-3 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h2 id="task-occurrence-history-heading" class="font-semibold">
          {{ t('task.detail.occurrences') }}
        </h2>
        <p class="text-sm text-muted-foreground">
          {{ t('task.detail.occurrencesDescription') }}
        </p>
      </div>
      <div class="flex items-center gap-2 text-xs text-muted-foreground">
        <span>{{ t('task.detail.completedCount', { count: state.summary.completed }) }}</span>
        <span aria-hidden="true">·</span>
        <span>{{
          t('task.detail.openCount', {
            count: state.summary.pending + state.summary.inProgress,
          })
        }}</span>
      </div>
    </div>

    <div v-if="state.hasOccurrences" class="border-y border-[hsl(var(--border-subtle))]">
      <TaskOccurrenceRow
        v-for="occurrence in state.occurrences"
        :key="occurrence.id"
        :occurrence="occurrence"
        :template="state.template"
        :busy="state.busyOccurrenceId === String(occurrence.id)"
        @open-plan="noop"
        @complete="emit('complete', $event)"
        @uncomplete="emit('uncomplete', $event)"
        @missed="emit('missed', $event)"
        @skip="emit('skip', $event)"
        @checklist-change="
          (occurrenceId, definitionId, completed, expectedVersion) =>
            emit('checklist-change', occurrenceId, definitionId, completed, expectedVersion)
        "
      />
    </div>
    <AppEmptyState
      v-else
      :icon="CalendarClock"
      :title="t('task.detail.noOccurrences')"
      density="inline"
      testid="task-detail-occurrences-empty"
    />
  </section>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { CalendarClock } from '@lucide/vue';
import TaskOccurrenceRow from '../TaskOccurrenceRow.vue';
import type { TaskDetailOccurrenceHistoryState } from './types';
import { useTaskUiHost } from '../../task-ui-host';

const taskHost = useTaskUiHost();

const AppEmptyState = taskHost.components['AppEmptyState'];

defineProps<{ state: TaskDetailOccurrenceHistoryState }>();

const emit = defineEmits<{
  complete: [occurrenceId: string];
  uncomplete: [occurrenceId: string];
  missed: [occurrenceId: string];
  skip: [occurrenceId: string];
  'checklist-change': [
    occurrenceId: string,
    definitionId: string,
    completed: boolean,
    expectedVersion: number,
  ];
}>();

const { t } = useI18n();
const noop = () => undefined;
</script>

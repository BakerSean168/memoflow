<script setup lang="ts">
import type { TaskOccurrenceClientDTO, TaskPlanClientDTO } from '@memoflow/task-contracts';
import type { TaskCompletionAnimationPhase } from '../composables/useTaskCompletionTransition';
import TaskOccurrenceQuickRow from './TaskOccurrenceQuickRow.vue';
withDefaults(
  defineProps<{
    rows: { occurrence: TaskOccurrenceClientDTO; template: TaskPlanClientDTO }[];
    busyOccurrenceId?: string | null;
    /** Capsule chrome: status and metadata render as icons with digits. */
    compact?: boolean;
    overdue?: boolean;
    getCompletionPhase?: (occurrenceId: string) => TaskCompletionAnimationPhase | null;
  }>(),
  { busyOccurrenceId: null, compact: false, overdue: false, getCompletionPhase: undefined },
);
const emit = defineEmits<{
  'open-plan': [id: string];
  complete: [id: string];
  uncomplete: [id: string];
  missed: [id: string];
  skip: [id: string];
  'checklist-change': [
    id: string,
    definitionId: string,
    completed: boolean,
    expectedVersion: number,
  ];
}>();
</script>
<template>
  <TaskOccurrenceQuickRow
    v-for="row in rows"
    :key="row.occurrence.id"
    :occurrence="row.occurrence"
    :template="row.template"
    :busy="busyOccurrenceId === String(row.occurrence.id)"
    :disabled="busyOccurrenceId !== null"
    :compact="compact"
    :overdue="overdue"
    :completion-phase="getCompletionPhase?.(String(row.occurrence.id)) ?? null"
    @open-plan="emit('open-plan', $event)"
    @complete="emit('complete', $event)"
    @uncomplete="emit('uncomplete', $event)"
    @missed="emit('missed', $event)"
    @skip="emit('skip', $event)"
    @checklist-change="
      (id, definitionId, completed, version) =>
        emit('checklist-change', id, definitionId, completed, version)
    "
  />
</template>

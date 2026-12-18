<template>
  <section data-testid="task-detail-linked-notes">
    <h2 class="font-semibold">{{ t('task.detail.linkedNotes') }}</h2>
    <div v-if="notes.length" class="mt-3 divide-y border-y border-[hsl(var(--border-subtle))]">
      <div v-for="note in notes" :key="note.relationId" class="py-3 text-sm">
        <template v-if="note.state === 'Resolved'">
          <div class="font-medium">{{ note.title }}</div>
          <div class="text-muted-foreground">{{ note.relativePath }}</div>
          <p class="mt-1 text-muted-foreground">{{ note.excerpt }}</p>
        </template>
        <span v-else class="text-muted-foreground">{{ t('task.detail.linkedNoteMissing') }}</span>
      </div>
    </div>
    <p v-else class="mt-2 text-sm text-muted-foreground">
      {{ t('task.detail.noLinkedNotes') }}
    </p>
  </section>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import type { TaskPlanWorkspace } from '@memoflow/task-workspace-contracts';

defineProps<{ notes: TaskPlanWorkspace['linkedNotes'] }>();
const { t } = useI18n();
</script>

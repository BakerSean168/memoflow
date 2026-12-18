<template>
  <section
    class="border-y border-[hsl(var(--border-subtle))] py-3"
    data-testid="task-detail-execution-summary"
  >
    <div class="grid grid-cols-[6.5rem_minmax(0,1fr)] items-start gap-3">
      <span class="pt-1.5 text-xs font-medium text-muted-foreground">
        {{ t('task.detail.executionStats') }}
      </span>
      <div class="flex min-w-0 flex-wrap items-center gap-1.5">
        <Badge
          variant="outline"
          class="h-7 rounded-full border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised)/0.46)] px-2 font-normal"
        >
          {{ t('task.detail.totalInstances') }} {{ summary.total }}
        </Badge>
        <Badge
          variant="outline"
          class="h-7 rounded-full border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised)/0.46)] px-2 font-normal"
        >
          {{ t('task.detail.completed') }} {{ summary.completed }}
        </Badge>
        <Badge variant="secondary" class="h-7 rounded-full px-2 font-normal">
          {{ t('task.detail.completionRate') }} {{ summary.completionRate }}%
        </Badge>
        <Badge
          variant="outline"
          class="h-7 rounded-full border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised)/0.46)] px-2 font-normal"
        >
          {{
            t('task.detail.openCount', {
              count: summary.pending + summary.inProgress,
            })
          }}
        </Badge>
        <Badge
          v-if="summary.missed"
          variant="outline"
          class="h-7 rounded-full border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised)/0.46)] px-2 font-normal"
        >
          {{ t('task.detail.instanceStatusMissed') }} {{ summary.missed }}
        </Badge>
        <Badge
          v-if="summary.skipped"
          variant="outline"
          class="h-7 rounded-full border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised)/0.46)] px-2 font-normal"
        >
          {{ t('task.detail.instanceStatusSkipped') }} {{ summary.skipped }}
        </Badge>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { Badge } from '@memoflow/ui-vue-shadcn';
import type { TaskDetailExecutionSummaryState } from './types';

defineProps<{ summary: TaskDetailExecutionSummaryState }>();
const { t } = useI18n();
</script>

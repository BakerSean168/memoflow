<script setup lang="ts">
import { computed, ref, onMounted, onUnmounted, type Component } from 'vue';
import { isTaskOccurrenceOverdue } from '../utils/task-occurrence-presentation';
import { useI18n } from 'vue-i18n';
import {
  ArrowRight,
  CalendarDays,
  CheckCircle2,
  CircleAlert,
  CircleCheck,
  Plus,
} from '@lucide/vue';
import { Button, Input, progressFillStyle, progressGlowStyle } from '@memoflow/ui-vue-shadcn';
import type { TaskOccurrenceClientDTO, TaskPlanClientDTO } from '@memoflow/task-contracts';
import {
  useTaskOccurrenceActionCoordinator,
  type TaskOccurrenceOperations,
} from '../composables/useTaskOccurrenceActionCoordinator';
import { useTaskPlanMutations } from '../composables/useTaskPlanMutations';
import { buildQuickTaskRequest } from '../utils/quick-task-request';
import TaskCompletionMeasurementDialog from './dialogs/TaskCompletionMeasurementDialog.vue';
import TaskOccurrenceCompactList from './TaskOccurrenceCompactList.vue';
import { taskUiHost } from '../task-ui-host';
const CapsulePreviewFooter = taskUiHost.components['CapsulePreviewFooter'];
const CapsulePreviewHeader = taskUiHost.components['CapsulePreviewHeader'];
const CapsulePreviewShell = taskUiHost.components['CapsulePreviewShell'];
const CapsulePreviewState = taskUiHost.components['CapsulePreviewState'];

const props = withDefaults(
  defineProps<{
    title: string;
    subtitle?: string;
    occurrences: TaskOccurrenceClientDTO[];
    templates: TaskPlanClientDTO[];
    operations?: TaskOccurrenceOperations;
    loading?: boolean;
    error?: string | null;
    quickCreate?: boolean;
    viewAll?: boolean;
    summary?: boolean;
    /** Header keeps only the actionable overdue count; the capsule uses this. */
    compactSummary?: boolean;
  }>(),
  {
    subtitle: '',
    loading: false,
    error: null,
    quickCreate: false,
    viewAll: true,
    summary: true,
    compactSummary: false,
  },
);
const emit = defineEmits<{
  'open-plan': [id: string];
  'view-all': [];
  retry: [];
  created: [];
  completed: [occurrence: TaskOccurrenceClientDTO];
}>();
const { t } = useI18n();
const actionCoordinator = useTaskOccurrenceActionCoordinator({
  operations: props.operations,
  resolveGoalBinding: (id) => {
    const occurrence = props.occurrences.find((item) => String(item.id) === id);
    return props.templates.find((plan) => plan.id === occurrence?.planId)?.goalBinding;
  },
});
const {
  busyOccurrenceId,
  requestComplete,
  requestUncomplete,
  requestMissed,
  requestSkip,
  requestChecklistChange,
} = actionCoordinator;
const { createPlanSafe, isSaving: isCreatingQuickTask } = useTaskPlanMutations();
const quickTaskOpen = ref(false);
const quickTaskTitle = ref('');
const completedCount = computed(
  () => props.occurrences.filter((item) => item.status === 'Completed').length,
);
// Completion progress is measured against actionable occurrences only:
// Missed/Skipped are terminal exits and no longer occupy the rate (#915).
const actionableCount = computed(
  () =>
    props.occurrences.filter((item) => item.status !== 'Missed' && item.status !== 'Skipped')
      .length,
);
const progressPct = computed(() =>
  actionableCount.value ? Math.round((completedCount.value / actionableCount.value) * 100) : 0,
);
const now = ref(Date.now());
let clock: ReturnType<typeof setInterval>;
onMounted(() => {
  clock = setInterval(() => {
    now.value = Date.now();
  }, 60_000);
});
onUnmounted(() => clearInterval(clock));
const groupIndex = (item: TaskOccurrenceClientDTO) =>
  ['Completed', 'Missed', 'Skipped'].includes(item.status)
    ? 2
    : isTaskOccurrenceOverdue(item, now.value)
      ? 0
      : 1;
const overdueCount = computed(
  () => props.occurrences.filter((item) => groupIndex(item) === 0).length,
);
const missingDetails = computed(() =>
  props.occurrences.some(
    (item) => !props.templates.some((plan) => String(plan.id) === String(item.planId)),
  ),
);
const visibleRows = computed(() => {
  const templates = new Map(props.templates.map((plan) => [String(plan.id), plan]));
  return [...props.occurrences]
    .sort(
      (a, b) =>
        groupIndex(a) - groupIndex(b) ||
        a.dueAt - b.dueAt ||
        String(a.id).localeCompare(String(b.id)),
    )
    .flatMap((occurrence) => {
      const template = templates.get(String(occurrence.planId));
      return template ? [{ occurrence, template }] : [];
    });
});
const GROUP_DEFS = [
  { kind: 'overdue', title: '逾期', ariaKey: 'task.capsule.overdue' },
  { kind: 'today', title: '今日待办', ariaKey: 'shell.taskWorkspace.today' },
  { kind: 'done', title: '已结束', ariaKey: 'task.capsule.done' },
] as const;
const GROUP_ICONS: Record<(typeof GROUP_DEFS)[number]['kind'], Component> = {
  overdue: CircleAlert,
  today: CalendarDays,
  done: CircleCheck,
};
const groups = computed(() =>
  GROUP_DEFS.map((definition, index) => ({
    ...definition,
    rows: visibleRows.value.filter((row) => groupIndex(row.occurrence) === index),
  })).filter((group) => group.rows.length),
);
function groupAria(group: { ariaKey: string; rows: unknown[] }): string {
  return `${t(group.ariaKey)} ${group.rows.length}`;
}
async function completeOccurrence(id: string) {
  const result = await requestComplete(id);
  if (result) emit('completed', result);
}
async function createQuickTask() {
  const title = quickTaskTitle.value.trim();
  if (!title || isCreatingQuickTask.value) return;
  if (!(await createPlanSafe(buildQuickTaskRequest(title), 'quick'))) return;
  quickTaskTitle.value = '';
  quickTaskOpen.value = false;
  emit('created');
}
</script>

<template>
  <CapsulePreviewShell max-height="38rem" data-testid="task-quick-preview">
    <CapsulePreviewHeader
      :title="title"
      :subtitle="compactSummary ? undefined : subtitle || '今日与逾期'"
    >
      <template v-if="compactSummary" #subtitle>
        <span
          class="inline-flex items-center"
          role="img"
          :aria-label="subtitle || t('shell.taskWorkspace.today')"
          :title="subtitle || t('shell.taskWorkspace.today')"
        >
          <CalendarDays class="h-3 w-3" aria-hidden="true" />
        </span>
      </template>
      <template v-if="summary && (!compactSummary || overdueCount > 0)" #summary>
        <span
          v-if="compactSummary"
          class="inline-flex items-center gap-1"
          role="img"
          :aria-label="t('task.capsule.overdueCount', { count: overdueCount })"
          :title="t('task.capsule.overdueCount', { count: overdueCount })"
          data-testid="task-quick-count"
        >
          <CircleAlert class="h-3 w-3" aria-hidden="true" />
          <span class="tabular-nums" aria-hidden="true">{{ overdueCount }}</span>
        </span>
        <template v-else>
          <span v-if="!loading || occurrences.length">逾期 {{ overdueCount }} · </span>
          <span data-testid="task-quick-count">
            {{
              loading && !occurrences.length
                ? '—'
                : `完成 ${completedCount} / 可执行 ${actionableCount}`
            }}
          </span>
        </template>
      </template>
      <template #actions>
        <Button
          v-if="quickCreate"
          data-testid="task-quick-quick-task"
          size="icon-xs"
          variant="ghost"
          aria-label="快速新增任务"
          @click="quickTaskOpen = !quickTaskOpen"
          ><Plus
        /></Button>
      </template>

      <div
        v-if="summary && !compactSummary && occurrences.length"
        class="relative mt-2 h-1 overflow-hidden rounded-full bg-muted"
        :style="progressGlowStyle(progressPct)"
        data-testid="task-quick-progress-track"
      >
        <div
          class="h-full w-full transition-[clip-path] duration-500"
          :style="progressFillStyle(progressPct)"
          data-testid="task-quick-progress"
          :data-progress="progressPct"
        />
      </div>
      <form
        v-if="quickCreate && quickTaskOpen"
        class="flex w-full items-center gap-2"
        data-testid="task-quick-quick-create"
        @submit.prevent="createQuickTask"
      >
        <Input
          v-model="quickTaskTitle"
          class="flex-1 text-sm"
          :placeholder="t('task.quickTask.placeholder')"
          :disabled="isCreatingQuickTask"
          maxlength="200"
          autofocus
          @keydown.escape.prevent="
            quickTaskOpen = false;
            quickTaskTitle = '';
          "
        />
        <Button
          type="submit"
          size="sm"
          class="px-2 text-xs"
          :disabled="!quickTaskTitle.trim() || isCreatingQuickTask"
          :loading="isCreatingQuickTask"
        >
          {{ t('common.add') }}
        </Button>
      </form>
    </CapsulePreviewHeader>

    <CapsulePreviewState
      v-if="loading && occurrences.length === 0"
      kind="loading"
      data-testid="task-quick-loading"
    />

    <CapsulePreviewState
      v-else-if="error && !occurrences.length"
      kind="error"
      data-testid="task-quick-error"
    >
      <p class="max-w-64">{{ error }}</p>
      <Button type="button" variant="ghost" size="xs" @click="emit('retry')">
        {{ t('common.retry') }}
      </Button>
    </CapsulePreviewState>

    <CapsulePreviewState
      v-else-if="occurrences.length === 0"
      kind="empty"
      :icon="CheckCircle2"
      data-testid="task-quick-empty"
    >
      {{ t('task.quickSurface.empty') }}
    </CapsulePreviewState>

    <div v-else class="min-h-0 flex-1 overflow-y-auto py-2 pr-0.5" data-testid="task-quick-list">
      <CapsulePreviewState
        v-if="error || missingDetails"
        :kind="error ? 'error' : 'warning'"
        layout="inline"
      >
        <span>{{ error || '部分任务详情未加载' }}</span>
        <Button size="xs" variant="ghost" @click="emit('retry')">{{ t('common.retry') }}</Button>
      </CapsulePreviewState>
      <CapsulePreviewState v-else-if="loading" kind="refreshing">更新中</CapsulePreviewState>
      <section v-for="group in groups" :key="group.kind" class="mb-3 space-y-1">
        <p
          v-if="compactSummary"
          class="flex items-center gap-1 text-xs tabular-nums text-muted-foreground"
          role="img"
          :aria-label="groupAria(group)"
          :title="groupAria(group)"
          :data-testid="`task-quick-group-${group.kind}`"
        >
          <component :is="GROUP_ICONS[group.kind]" class="h-3 w-3 shrink-0" aria-hidden="true" />
          <span aria-hidden="true">{{ group.rows.length }}</span>
        </p>
        <p v-else class="text-xs text-muted-foreground">
          {{ group.title }} {{ group.rows.length }}
        </p>
        <TaskOccurrenceCompactList
          :rows="group.rows"
          :busy-occurrence-id="busyOccurrenceId"
          :compact="compactSummary"
          @open-plan="emit('open-plan', $event)"
          @complete="completeOccurrence"
          @uncomplete="requestUncomplete"
          @missed="requestMissed"
          @skip="requestSkip"
          @checklist-change="requestChecklistChange"
        />
      </section>
    </div>

    <CapsulePreviewFooter v-if="viewAll" align="between">
      <div class="flex w-full items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          class="flex h-8 items-center gap-2 px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
          v-if="quickCreate"
          data-testid="task-quick-quick-task"
          @click="quickTaskOpen = true"
        >
          <Plus class="h-3.5 w-3.5" />
          {{ t('task.quickTask.title') }}
        </Button>

        <Button
          type="button"
          variant="ghost"
          class="flex h-8 items-center gap-1 px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
          v-if="viewAll"
          data-testid="task-quick-view-all"
          @click="emit('view-all')"
        >
          {{ t('task.quickSurface.viewAll') }}
          <ArrowRight class="h-3.5 w-3.5" />
        </Button>
      </div>
    </CapsulePreviewFooter>
    <TaskCompletionMeasurementDialog
      :coordinator="actionCoordinator"
      @completed="emit('completed', $event)"
    />
  </CapsulePreviewShell>
</template>

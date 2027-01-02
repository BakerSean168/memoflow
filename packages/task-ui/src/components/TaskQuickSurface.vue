<script setup lang="ts">
import { computed, ref, onMounted, onUnmounted, type Component } from 'vue';
import { isTaskOccurrenceOverdue } from '../utils/task-occurrence-presentation';
import { useI18n } from 'vue-i18n';
import {
  ArrowRight,
  CalendarDays,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Plus,
} from '@lucide/vue';
import {
  AnimatedNumber,
  Button,
  DEFAULT_LIST_AUTO_ANIMATE_OPTIONS,
  Input,
  progressFillStyle,
  progressGlowStyle,
  vAutoAnimate,
} from '@memoflow/ui-vue-shadcn';
import type { TaskOccurrenceClientDTO, TaskPlanClientDTO } from '@memoflow/task-contracts';
import {
  useTaskOccurrenceActionCoordinator,
  type TaskOccurrenceOperations,
} from '../composables/useTaskOccurrenceActionCoordinator';
import { useTaskCompletionTransition } from '../composables/useTaskCompletionTransition';
import { useTaskPlanMutations } from '../composables/useTaskPlanMutations';
import { buildQuickTaskRequest } from '../utils/quick-task-request';
import TaskCompletionMeasurementDialog from './dialogs/TaskCompletionMeasurementDialog.vue';
import TaskOccurrenceCompactList from './TaskOccurrenceCompactList.vue';
import { useTaskUiHost } from '../task-ui-host';

const taskHost = useTaskUiHost();

const CapsulePreviewFooter = taskHost.components['CapsulePreviewFooter'];
const CapsulePreviewHeader = taskHost.components['CapsulePreviewHeader'];
const CapsulePreviewShell = taskHost.components['CapsulePreviewShell'];
const CapsulePreviewState = taskHost.components['CapsulePreviewState'];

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
const doneExpanded = ref(false);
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
const completionTransition = useTaskCompletionTransition({
  occurrences: () => props.occurrences,
  resolveGroup: groupIndex,
});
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
  return completionTransition
    .mergeAnimating(props.occurrences)
    .sort(
      (a, b) =>
        completionTransition.getEffectiveGroup(a) - completionTransition.getEffectiveGroup(b) ||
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
const GROUP_HEADER_CLASSES: Record<
  (typeof GROUP_DEFS)[number]['kind'],
  { icon: string; label: string; count: string }
> = {
  overdue: {
    icon: 'text-destructive',
    label: 'text-destructive/90 font-medium',
    count:
      'rounded-full bg-destructive/15 px-1.5 py-0.5 text-[10px] font-semibold text-destructive',
  },
  today: {
    icon: 'text-info',
    label: 'text-foreground/85 font-medium',
    count: 'rounded-full bg-info/12 px-1.5 py-0.5 text-[10px] font-medium text-info',
  },
  done: {
    icon: 'text-success/80',
    label: 'text-muted-foreground',
    count: 'text-muted-foreground',
  },
};
const groups = computed(() =>
  GROUP_DEFS.filter((definition) => !(props.compactSummary && definition.kind === 'done'))
    .map((definition, index) => ({
      ...definition,
      rows: visibleRows.value.filter(
        (row) => completionTransition.getEffectiveGroup(row.occurrence) === index,
      ),
    }))
    .filter((group) => group.rows.length),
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
  if (!(await createPlanSafe(buildQuickTaskRequest(title, taskHost), 'quick'))) return;
  quickTaskTitle.value = '';
  quickTaskOpen.value = false;
  emit('created');
}
</script>

<template>
  <CapsulePreviewShell max-height="38rem" data-testid="task-quick-preview">
    <CapsulePreviewHeader
      :title="title"
      :subtitle="compactSummary ? undefined : subtitle || undefined"
    >
      <template v-if="!compactSummary && summary" #summary>
        <span
          v-if="(!loading || occurrences.length) && overdueCount > 0"
          class="mr-1.5 font-medium text-destructive"
          ><AnimatedNumber :value="overdueCount" /> 逾期</span
        >
        <span data-testid="task-quick-count">
          <template v-if="loading && !occurrences.length">—</template>
          <template v-else
            ><AnimatedNumber :value="completedCount" /> / <AnimatedNumber :value="actionableCount"
          /></template>
        </span>
      </template>
      <!-- 查看全部 lives at the top-right of the card header, right after the
           count (完成 / 总数), instead of in a bottom footer (2027-01 request). -->
      <template v-if="viewAll" #action>
        <Button
          type="button"
          variant="ghost"
          data-testid="task-quick-view-all"
          class="flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] font-normal text-muted-foreground hover:bg-[hsl(var(--hover))] hover:text-foreground"
          @click="emit('view-all')"
        >
          {{ t('task.quickSurface.viewAll') }}
          <ArrowRight class="h-3 w-3" />
        </Button>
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

      <!-- `overflow-x-clip` (never overflow-x-hidden) clips the completed-fill glow
           without turning the track into a scroll container: a 6px drop shadow
           horizontally overflows the track box, and an `overflow-hidden` box is
           still programmatically scrollable, so tap/focus into the list could
           shift the whole card sideways on the phone (2027-01 X-axis scroll). -->
      <div
        v-if="summary && !compactSummary && occurrences.length"
        class="relative mt-2 h-1 overflow-x-clip rounded-full bg-muted"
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
      <p class="max-w-64 min-w-0 [overflow-wrap:anywhere]">{{ error }}</p>
      <Button type="button" variant="ghost" size="xs" @click="emit('retry')">
        {{ t('common.retry') }}
      </Button>
    </CapsulePreviewState>

    <CapsulePreviewState
      v-else-if="
        occurrences.length === 0 ||
        (compactSummary && groups.length === 0 && !error && !missingDetails)
      "
      kind="empty"
      :icon="CheckCircle2"
      data-testid="task-quick-empty"
    >
      {{ t('task.quickSurface.empty') }}
    </CapsulePreviewState>

    <!-- `[overflow-x:clip]` keeps the list free of any horizontal scroll range:
           `overflow-y-auto` alone forces `overflow-x` to compute to `auto`, so a
           single sub-pixel-wide row would let the list pan sideways inside the
           page (2027-01 X-axis scroll). Clipped (not hidden) so the box is never
           a scroll container at all. -->
    <div
      v-else
      class="-mr-2.5 min-h-0 flex-1 overflow-y-auto scrollbar-gutter-stable py-2 pr-2.5 [overflow-anchor:none] [overflow-x:clip]"
      data-testid="task-quick-list"
    >
      <CapsulePreviewState
        v-if="error || missingDetails"
        :kind="error ? 'error' : 'warning'"
        layout="inline"
      >
        <span class="min-w-0 [overflow-wrap:anywhere]">{{ error || '部分任务详情未加载' }}</span>
        <Button size="xs" variant="ghost" @click="emit('retry')">{{ t('common.retry') }}</Button>
      </CapsulePreviewState>
      <section
        v-for="group in groups"
        :key="group.kind"
        v-auto-animate="DEFAULT_LIST_AUTO_ANIMATE_OPTIONS"
        class="mb-3 space-y-1 border-t border-[hsl(var(--border-subtle)/0.5)] pt-3 first:border-t-0 first:pt-0 last:mb-0"
      >
        <Button
          v-if="group.kind === 'done'"
          type="button"
          variant="ghost"
          size="xs"
          class="flex h-auto w-full justify-start gap-1 rounded px-1 py-0.5 text-left text-xs font-normal tabular-nums text-muted-foreground transition-colors hover:bg-[hsl(var(--hover)/0.55)] hover:text-foreground"
          :aria-expanded="doneExpanded"
          :aria-label="compactSummary ? groupAria(group) : undefined"
          :title="compactSummary ? groupAria(group) : undefined"
          :data-testid="`task-quick-group-${group.kind}`"
          @click="doneExpanded = !doneExpanded"
        >
          <ChevronRight
            class="h-3 w-3 shrink-0 transition-transform duration-200"
            :class="{ 'rotate-90': doneExpanded }"
            aria-hidden="true"
          />
          <template v-if="compactSummary">
            <component
              :is="GROUP_ICONS[group.kind]"
              class="h-3 w-3 shrink-0"
              :class="GROUP_HEADER_CLASSES[group.kind].icon"
              aria-hidden="true"
            />
            <span :class="GROUP_HEADER_CLASSES[group.kind].label">{{ t(group.ariaKey) }}</span>
            <AnimatedNumber
              :value="group.rows.length"
              :class="GROUP_HEADER_CLASSES[group.kind].count"
              aria-hidden="true"
            />
          </template>
          <template v-else>
            <span>{{ group.title }}</span>
            <AnimatedNumber :value="group.rows.length" />
          </template>
        </Button>
        <p
          v-else-if="compactSummary"
          class="flex min-w-0 items-center gap-1.5 px-1.5 py-0.5 text-xs tabular-nums"
          role="img"
          :aria-label="groupAria(group)"
          :title="groupAria(group)"
          :data-testid="`task-quick-group-${group.kind}`"
        >
          <component
            :is="GROUP_ICONS[group.kind]"
            class="h-3.5 w-3.5 shrink-0"
            :class="GROUP_HEADER_CLASSES[group.kind].icon"
            aria-hidden="true"
          />
          <span :class="GROUP_HEADER_CLASSES[group.kind].label" aria-hidden="true">{{
            t(group.ariaKey)
          }}</span>
          <AnimatedNumber
            :value="group.rows.length"
            :class="GROUP_HEADER_CLASSES[group.kind].count"
            aria-hidden="true"
          />
        </p>
        <p
          v-else
          class="flex min-w-0 items-center gap-1.5 px-1 text-xs"
          :class="GROUP_HEADER_CLASSES[group.kind].label"
        >
          <component
            :is="GROUP_ICONS[group.kind]"
            class="h-3.5 w-3.5 shrink-0"
            :class="GROUP_HEADER_CLASSES[group.kind].icon"
            aria-hidden="true"
          />
          <span>{{ group.title }}</span>
          <AnimatedNumber
            :value="group.rows.length"
            :class="GROUP_HEADER_CLASSES[group.kind].count"
          />
        </p>
        <TaskOccurrenceCompactList
          v-if="group.kind !== 'done' || doneExpanded"
          :rows="group.rows"
          :busy-occurrence-id="busyOccurrenceId"
          :compact="compactSummary"
          :overdue="group.kind === 'overdue'"
          :get-completion-phase="completionTransition.getPhase"
          @open-plan="emit('open-plan', $event)"
          @complete="completeOccurrence"
          @uncomplete="requestUncomplete"
          @missed="requestMissed"
          @skip="requestSkip"
          @checklist-change="requestChecklistChange"
        />
      </section>
    </div>

    <CapsulePreviewFooter v-if="viewAll && quickCreate" align="between">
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
      </div>
    </CapsulePreviewFooter>
    <TaskCompletionMeasurementDialog
      :coordinator="actionCoordinator"
      @completed="emit('completed', $event)"
    />
  </CapsulePreviewShell>
</template>

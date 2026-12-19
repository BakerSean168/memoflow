<template>
  <Dialog
    :open="true"
    @update:open="
      (open) => {
        if (!open) emit('close');
      }
    "
  >
    <ProductDialogShell
      @request-close="emit('close')"
      :open="true"
      test-id="goal-kr-inspect"
      recipe="inspect"
      size="lg"
      height-mode="workspace"
      initial-focus-selector="[data-testid=goal-kr-inspect-close]"
      body-class="space-y-5 overflow-x-hidden"
    >
      <template #title>{{ keyResult?.title ?? t('goal.inspect.krUnavailable') }}</template>
      <template #description>{{ goal.name }} · {{ t('goal.inspect.description') }}</template>
      <template v-if="keyResult">
        <GoalKeyResultTrajectoryPlot
          readonly
          size="inspect"
          :completed="keyResult.isCompleted"
          :initial-value="keyResult.progress.initialValue"
          :current-value="keyResult.progress.currentValue"
          :target-value="keyResult.progress.targetValue"
          :unit="keyResult.progress.unit ?? ''"
          :start-label="formatShortTarget(goal.start)"
          :current-label="
            keyResult.isCompleted
              ? formatShortDateMs(keyResult.updatedAt)
              : formatShortYmd(getProductTodayYmd())
          "
          :target-label="formatShortTarget(keyResult.target ?? goal.target)"
          :disabled="!!goal.archivedAt"
          :check-in-label="t('goal.recordDialog.addTitle')"
          check-in-test-id="goal-inspect-check-in"
          @check-in="emit('check-in')"
        />
        <div class="flex flex-wrap items-center gap-2" data-testid="goal-inspect-metadata">
          <Badge variant="secondary" class="rounded-full px-2.5 py-0.5 text-xs font-normal">
            {{ getKeyResultCalculationLabel(keyResult.progress.aggregationMethod, t) }}
          </Badge>
          <Badge
            variant="secondary"
            class="rounded-full px-2.5 py-0.5 text-xs font-normal tabular-nums"
          >
            {{ t('goal.dialog.krWeightShort') }} {{ keyResult.weight }}
          </Badge>
          <Badge variant="secondary" class="rounded-full px-2.5 py-0.5 text-xs font-normal">
            {{ t(keyResult.isCompleted ? 'goal.inspect.completed' : 'goal.inspect.incomplete') }}
            · {{ Math.round(keyResult.progressPercentage) }}%
          </Badge>
          <Badge variant="secondary" class="rounded-full px-2.5 py-0.5 text-xs font-normal">
            {{ timeframeLabel(keyResult.target ?? goal.target) }}
          </Badge>
        </div>
        <p class="text-xs text-muted-foreground" data-testid="goal-inspect-method-explanation">
          {{ getKeyResultCalculationExplanation(keyResult.progress.aggregationMethod, t) }}
        </p>
        <div class="space-y-1">
          <p class="text-xs font-medium text-muted-foreground">
            {{ t('goal.dialog.description') }}
          </p>
          <p
            class="whitespace-pre-wrap break-words text-sm"
            :class="
              keyResult.description ? 'text-foreground/90' : 'text-xs text-muted-foreground/70'
            "
          >
            {{ keyResult.description || t('goal.inspect.noDescription') }}
          </p>
        </div>
        <section class="space-y-2.5" data-testid="goal-inspect-records">
          <div class="flex items-center gap-2">
            <h2 class="text-sm font-semibold">{{ t('goal.inspect.history') }}</h2>
            <span
              class="rounded-full bg-muted/60 px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground"
            >
              {{ t('goal.inspect.loaded', { count: records.length, total: recordTotal }) }}
            </span>
          </div>
          <div
            v-if="recordError"
            role="alert"
            class="flex items-center justify-between rounded-lg border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs text-destructive"
          >
            <span>{{ t('common.operationFailed') }}</span>
            <Button
              size="xs"
              variant="ghost"
              data-testid="goal-inspect-records-more"
              @click="loadRecords(generation)"
              >{{ t('goal.inspect.retry') }}</Button
            >
          </div>
          <p
            v-else-if="recordLoading && !records.length"
            role="status"
            class="py-4 text-center text-xs text-muted-foreground"
          >
            {{ t('common.loading') }}
          </p>
          <p v-else-if="!records.length" class="py-4 text-center text-xs text-muted-foreground/70">
            {{ t('goal.inspect.noRecords') }}
          </p>
          <div
            v-else
            class="divide-y divide-[hsl(var(--border-subtle)/0.5)] rounded-lg border border-[hsl(var(--border-subtle)/0.6)]"
          >
            <div v-for="record in records" :key="record.id" :data-record-id="record.id" class="p-1">
              <GoalRecordCard :record="record" class="border-0 bg-transparent shadow-none" />
              <p class="break-words px-2 pb-1 text-[11px] text-muted-foreground">
                {{ sourceContext(record) }}
              </p>
            </div>
          </div>
          <Button
            v-if="!recordError && records.length < recordTotal"
            variant="ghost"
            size="sm"
            class="w-full text-xs text-muted-foreground"
            :disabled="recordLoading"
            data-testid="goal-inspect-records-more"
            @click="loadRecords(generation)"
            >{{ t('goal.inspect.loadMore') }}</Button
          >
        </section>
        <section class="space-y-2.5" data-testid="goal-inspect-tasks">
          <div class="flex items-center gap-2">
            <h2 class="text-sm font-semibold">{{ t('goal.list.tasks') }}</h2>
            <span
              v-if="taskAvailability !== 'Unavailable'"
              class="rounded-full bg-muted/60 px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground"
            >
              {{ t('goal.inspect.loaded', { count: tasks.length, total: taskTotal }) }}
            </span>
          </div>
          <p
            v-if="taskAvailability === 'Unavailable'"
            class="py-4 text-center text-xs text-muted-foreground/70"
          >
            {{ t('goal.inspect.tasksUnavailable') }}
          </p>
          <template v-else>
            <div
              v-if="taskError"
              role="alert"
              class="flex items-center justify-between rounded-lg border border-destructive/25 bg-destructive/5 px-3 py-2 text-xs text-destructive"
            >
              <span>{{ t('common.operationFailed') }}</span>
              <Button
                size="xs"
                variant="ghost"
                data-testid="goal-inspect-tasks-more"
                @click="loadTasks(generation)"
                >{{ t('goal.inspect.retry') }}</Button
              >
            </div>
            <p
              v-else-if="taskLoading && !tasks.length"
              role="status"
              class="py-4 text-center text-xs text-muted-foreground"
            >
              {{ t('common.loading') }}
            </p>
            <p v-else-if="!tasks.length" class="py-4 text-center text-xs text-muted-foreground/70">
              {{ t('goal.inspect.noTasks') }}
            </p>
            <div
              v-else
              class="divide-y divide-[hsl(var(--border-subtle)/0.5)] rounded-lg border border-[hsl(var(--border-subtle)/0.6)]"
            >
              <Button
                v-for="task in tasks"
                :key="task.taskPlanId"
                variant="ghost"
                class="h-auto w-full justify-between rounded-none px-3 py-2 text-left text-xs font-medium hover:bg-[hsl(var(--hover)/0.5)]"
                @click="emit('open-task', task.taskPlanId)"
              >
                <span class="min-w-0 flex-1 truncate">{{ task.name }}</span>
                <span class="ml-2 shrink-0 text-muted-foreground">→</span>
              </Button>
            </div>
            <Button
              v-if="!taskError && tasks.length < taskTotal"
              variant="ghost"
              size="sm"
              class="w-full text-xs text-muted-foreground"
              :disabled="taskLoading"
              data-testid="goal-inspect-tasks-more"
              @click="loadTasks(generation)"
              >{{ t('goal.inspect.loadMore') }}</Button
            >
            <Button
              v-if="taskTotal > 0"
              variant="ghost"
              size="sm"
              class="w-full text-xs text-muted-foreground"
              data-testid="goal-inspect-task-scope"
              @click="emit('open-task-scope')"
              >{{ t('goal.inspect.viewTasks') }} →</Button
            >
          </template>
        </section>
      </template>
      <p
        v-else
        role="alert"
        data-testid="goal-kr-not-found"
        class="py-6 text-center text-xs text-muted-foreground"
      >
        {{ t('goal.inspect.krUnavailable') }}
      </p>
    </ProductDialogShell>
  </Dialog>
</template>

<script setup lang="ts">
import { useGoalUiHost } from '../../goal-ui-host';
const goalHost = useGoalUiHost();
const { ProductDialogShell } = goalHost.components;
const { GOAL_SERVICE_KEY } = goalHost;
const { useStrictInject } = goalHost;
const { formatProductYmd } = goalHost;
const { getProductTodayYmd } = goalHost;
import { onBeforeUnmount, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Badge, Button, Dialog } from '@memoflow/ui-vue-shadcn';
import {
  goalTimeframeLabel,
  type GoalClientDTO,
  type GoalRecordClientDTO,
  type GoalTimeframe,
  type KeyResultClientDTO,
} from '@memoflow/goal-contracts';
import type { GoalWorkspaceTaskPage } from '@memoflow/goal-workspace-contracts';

import GoalKeyResultTrajectoryPlot from '../GoalKeyResultTrajectoryPlot.vue';
import GoalRecordCard from '../cards/GoalRecordCard.vue';
import { getKeyResultCalculationLabel, getKeyResultCalculationExplanation } from '../../utils';

const props = defineProps<{
  goal: GoalClientDTO;
  keyResult: KeyResultClientDTO | null;
  taskAvailability: 'Available' | 'Unavailable';
  recordRevision: number;
}>();
const emit = defineEmits<{
  close: [];
  'check-in': [];
  'open-task': [id: string];
  'open-task-scope': [];
}>();
const { t, locale } = useI18n();
const service = useStrictInject(GOAL_SERVICE_KEY, 'GoalService');
const records = ref<GoalRecordClientDTO[]>([]);
const recordTotal = ref(0);
const recordLoading = ref(false);
const recordError = ref(false);
const tasks = ref<GoalWorkspaceTaskPage['items']>([]);
const taskTotal = ref(0);
const taskLoading = ref(false);
const taskError = ref(false);
const pageSize = 20;
let generation = 0;
function formatShortYmd(ymd: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return ymd;
  return new Intl.DateTimeFormat(locale.value, { month: 'short', day: 'numeric' }).format(
    new Date(y, m - 1, d),
  );
}
function formatShortDateMs(ms: number): string {
  return new Intl.DateTimeFormat(locale.value, { month: 'short', day: 'numeric' }).format(
    new Date(ms),
  );
}
function timeframeLabel(value: GoalTimeframe | null | undefined): string {
  return value ? goalTimeframeLabel(value, locale.value) : t('goal.dialog.krTrajectoryNotSet');
}
function formatShortTarget(value: GoalTimeframe | null | undefined): string {
  if (!value) return t('goal.dialog.krTrajectoryNotSet');
  if (value.kind === 'day') return formatShortYmd(value.date);
  return goalTimeframeLabel(value, locale.value);
}
function sourceContext(record: GoalRecordClientDTO): string {
  // The projection provides occurrence identity, not a Task title. Never infer a Task name from an ID.
  return t(
    !record.source
      ? record.authorship === 'Manual'
        ? 'goal.inspect.manualSource'
        : 'goal.inspect.sourceUnavailable'
      : record.source.type === 'TASK_TEMPLATE'
        ? 'goal.inspect.taskPlanSource'
        : 'goal.inspect.taskOccurrenceSource',
  );
}
async function loadRecords(session: number): Promise<void> {
  if (!props.keyResult || recordLoading.value) return;
  recordLoading.value = true;
  recordError.value = false;
  try {
    const result = await service.getGoalRecordsByKeyResult(
      String(props.goal.id),
      String(props.keyResult.id),
      { limit: pageSize, offset: records.value.length },
    );
    if (session !== generation) return;
    if (!result.ok) {
      recordError.value = true;
      return;
    }
    // Preserve canonical recordedAt/id descending order across pages; no chart arithmetic here.
    const page = result.data.records;
    if (!page.length && records.value.length < result.data.total) {
      recordError.value = true;
      return;
    }
    records.value.push(...page);
    recordTotal.value = result.data.total;
  } catch {
    if (session === generation) recordError.value = true;
  } finally {
    if (session === generation) recordLoading.value = false;
  }
}
async function loadTasks(session: number): Promise<void> {
  if (!props.keyResult || taskLoading.value || props.taskAvailability !== 'Available') return;
  taskLoading.value = true;
  taskError.value = false;
  try {
    const result = await service.getGoalWorkspaceTasks(String(props.goal.id), {
      keyResultId: String(props.keyResult.id),
      limit: pageSize,
      offset: tasks.value.length,
    });
    if (session !== generation) return;
    if (!result.ok) {
      taskError.value = true;
      return;
    }
    if (!result.data.items.length && tasks.value.length < result.data.total) {
      taskError.value = true;
      return;
    }
    tasks.value.push(...result.data.items);
    taskTotal.value = result.data.total;
  } catch {
    if (session === generation) taskError.value = true;
  } finally {
    if (session === generation) taskLoading.value = false;
  }
}
watch(
  () => [props.goal.id, props.keyResult?.id, props.recordRevision, props.taskAvailability],
  () => {
    const session = ++generation;
    records.value = [];
    tasks.value = [];
    recordTotal.value = taskTotal.value = 0;
    recordLoading.value = taskLoading.value = recordError.value = taskError.value = false;
    void loadRecords(session);
    void loadTasks(session);
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  generation += 1;
});
</script>

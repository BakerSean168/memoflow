<script setup lang="ts">
import { computed, onBeforeUnmount, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import { Plus, Target } from '@lucide/vue';
import { DailyTodoWidget } from '@memoflow/task-ui';
import RoutineUpcomingWidget from '@memoflow/routine-ui/components/RoutineUpcomingWidget';
import { GoalProgressWidget, useGoalHomeSummary } from '@memoflow/goal-ui';
import { getProductTime, productTimeRevision } from '../../shared/utils/product-time';

const props = defineProps<{ active: boolean }>();

const emit = defineEmits<{
  (e: 'open-route', module: 'goal' | 'task' | 'routine', route: string): void;
}>();

const { t, locale } = useI18n();
const {
  goals: goalProgress,
  isLoading,
  error: goalProgressError,
  refresh: refreshGoalSummary,
} = useGoalHomeSummary();
const goalReconciliationDelays = [0, 250, 500, 1_000, 2_000] as const;
let goalRefreshGeneration = 0;

const todayLabel = computed(() => {
  void productTimeRevision.value;
  const time = getProductTime();
  return time.format.slot('monthDayWeekday', time.now(), {
    locale: locale.value,
  });
});

watch(
  () => props.active,
  (active) => {
    if (active) void refreshGoalSummary();
  },
  { immediate: true },
);

async function refreshAfterTaskCompletion() {
  const generation = ++goalRefreshGeneration;
  for (const delay of goalReconciliationDelays) {
    if (delay > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    if (generation !== goalRefreshGeneration) return;
    await refreshGoalSummary();
  }
}

onBeforeUnmount(() => {
  goalRefreshGeneration++;
});
</script>

<template>
  <section
    class="@container/home h-full min-h-0 overflow-y-auto scrollbar-gutter-stable bg-[hsl(var(--background))]"
    data-testid="today-overview-panel"
    data-scroll-host="home"
  >
    <header
      class="sticky top-0 z-10 flex min-h-11 items-center justify-between gap-3 border-b border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface)/0.82)] px-3 py-1.5 shadow-[0_1px_0_hsl(var(--border)/0.04)] backdrop-blur-sm @2xl/home:px-4"
    >
      <div class="flex min-w-0 items-baseline gap-2.5">
        <h2 class="shrink-0 text-[14px] font-semibold tracking-[-0.01em] text-foreground">
          {{ t('shell.home.title') }}
        </h2>
        <p
          class="truncate text-[12px] text-[hsl(var(--foreground-subtle))]"
          data-testid="today-overview-date"
        >
          {{ todayLabel }}
        </p>
      </div>
      <div class="flex shrink-0 items-center gap-1.5" :aria-label="t('shell.home.directActions')">
        <Button
          variant="ghost"
          size="sm"
          class="h-7 rounded-md px-2 text-[12px] text-[hsl(var(--foreground-muted))] hover:bg-[hsl(var(--hover))] hover:text-foreground"
          data-testid="today-overview-create-goal"
          @click="emit('open-route', 'goal', '/goals?dialog=goal')"
        >
          <Target class="mr-1.5 h-3.5 w-3.5" />
          {{ t('shell.home.newGoal') }}
        </Button>
        <Button
          size="sm"
          class="h-7 rounded-md px-2 text-[12px] shadow-none"
          data-testid="today-overview-create-task"
          @click="emit('open-route', 'task', '/tasks?dialog=quick-task')"
        >
          <Plus class="mr-1.5 h-3.5 w-3.5" />
          {{ t('shell.home.quickTask') }}
        </Button>
      </div>
    </header>

    <div
      class="grid gap-3 p-3 @2xl/home:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] @2xl/home:items-start"
      data-testid="today-overview-widgets"
    >
      <DailyTodoWidget
        class="min-h-[9rem]"
        :active="active"
        @view-all="emit('open-route', 'task', '/tasks')"
        @open-plan="emit('open-route', 'task', `/tasks/${$event}`)"
        @completed="refreshAfterTaskCompletion"
      />
      <div class="grid gap-3">
        <RoutineUpcomingWidget
          class="min-h-[9rem]"
          :active="active"
          @view-all="emit('open-route', 'routine', '/routines')"
        />
        <GoalProgressWidget
          class="min-h-[9rem]"
          :goals="goalProgress"
          :loading="isLoading"
          :error="goalProgressError"
          @retry="refreshGoalSummary"
          @view-all="emit('open-route', 'goal', '/goals')"
          @select="(id) => emit('open-route', 'goal', `/goals/${id}`)"
        />
      </div>
    </div>
  </section>
</template>

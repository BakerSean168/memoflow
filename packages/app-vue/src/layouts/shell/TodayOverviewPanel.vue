<script setup lang="ts">
import { computed, onBeforeUnmount, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { DailyTodoWidget } from '@memoflow/task-ui';
import RoutineUpcomingWidget from '@memoflow/routine-ui/components/RoutineUpcomingWidget';
import { GoalProgressWidget, useGoalHomeSummary } from '@memoflow/goal-ui';
import { getProductTime, productTimeRevision } from '../../shared/utils/product-time';

const props = defineProps<{ active: boolean }>();

/**
 * 顶部栏的「新建目标」「快速任务」两个快捷按钮已移除（2027-01 用户实测反馈：
 * 滚动时任务行右侧操作按钮会压在它们上面重合）。入口删除即可：新建目标 /
 * 快速任务仍可从模块页入口与命令面板等既有路径进入，不改产品结构。
 */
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
    <!-- 标题行层级在内容之上：`relative z-20 isolate` 自成层叠上下文，
         滚动内容（含任务行 `z-10` 的操作按钮）从其下方穿过，不会重合。
         层级按现有顶栏约定取最小必要值（内容内最高的任务行操作按钮为 z-10；
         header 盖过它即可，且仍低于 banner 的 z-40 与弹窗 / Popover 的 z-50）。 -->
    <header
      class="sticky top-0 z-20 isolate flex min-h-11 items-center gap-3 border-b border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface)/0.82)] px-3 py-1.5 shadow-[0_1px_0_hsl(var(--border)/0.04)] backdrop-blur-sm @2xl/home:px-4"
      data-testid="today-overview-header"
    >
      <div class="flex min-w-0 items-baseline gap-2">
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

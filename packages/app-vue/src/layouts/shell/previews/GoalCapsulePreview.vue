<script setup lang="ts">
/**
 * Goal capsule quick workspace.
 *
 * Keeps attention-oriented Goal context in the header: nearest targets first,
 * progress and target window only when they carry a value. Editing remains
 * Goal-owned.
 */
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { CalendarDays, ListChecks, Target } from '@lucide/vue';
import { AnimatedNumber, Button } from '@memoflow/ui-vue-shadcn';
import {
  goalTimeframeEndBoundary,
  goalTimeframeLabel,
  type GoalHomeProgressItem,
  type GoalTimeframe,
} from '@memoflow/goal-contracts';
import { useGoalHomeSummary } from '@memoflow/goal-ui';
import {
  CapsulePreviewHeader,
  CapsulePreviewShell,
  CapsulePreviewState,
} from '../../../shared/components';

const DISPLAY_LIMIT = 5;

defineEmits<{
  select: [id: string];
}>();

const { t, locale } = useI18n();
const { goals: goalProgress, isLoading, error, ensure, refresh } = useGoalHomeSummary();

const localError = ref<string | null>(null);

const items = computed(() =>
  [...goalProgress.value]
    .sort((left, right) => {
      const leftTarget = targetSortKey(left);
      const rightTarget = targetSortKey(right);
      if (leftTarget !== rightTarget) return leftTarget.localeCompare(rightTarget);
      if (left.progress !== right.progress) return left.progress - right.progress;
      return left.name.localeCompare(right.name) || String(left.id).localeCompare(String(right.id));
    })
    .slice(0, DISPLAY_LIMIT),
);

function targetSortKey(goal: GoalHomeProgressItem): string {
  return goal.target ? goalTimeframeEndBoundary(goal.target) : '9999-12-31';
}

function targetLabel(goal: GoalHomeProgressItem): string | null {
  return goal.target ? goalTimeframeLabel(goal.target, locale.value) : null;
}

/** Visible target chip: digits only, day precision collapsed to MM/DD. */
function targetDigits(target: GoalTimeframe): string {
  switch (target.kind) {
    case 'day':
      return target.date.slice(5).replace('-', '/');
    case 'month':
      return `${target.year}/${String(target.month).padStart(2, '0')}`;
    case 'quarter':
      return `${target.year} Q${target.quarter}`;
    case 'halfYear':
      return `${target.year} H${target.half}`;
    case 'year':
      return String(target.year);
  }
}

function targetAria(goal: GoalHomeProgressItem): string {
  return `${t('goal.capsule.target')} ${targetLabel(goal) ?? ''}`.trim();
}

function keyResultAria(goal: GoalHomeProgressItem): string {
  return `${t('goal.capsule.keyResults')} ${goal.keyResultCount}`;
}

async function load(force = false) {
  localError.value = null;
  if (force) await refresh();
  else await ensure();
  if (error.value) localError.value = error.value;
}

onMounted(() => {
  void load();
});
</script>

<template>
  <CapsulePreviewShell
    max-height="min(528px, calc(var(--reka-popover-content-available-height, 560px) - 40px))"
    data-testid="goal-capsule-preview"
    data-capsule-workspace="goal"
  >
    <CapsulePreviewHeader :title="t('nav.capsule.goal')" />

    <CapsulePreviewState
      v-if="isLoading && items.length === 0"
      kind="loading"
      data-testid="goal-capsule-loading"
    />

    <CapsulePreviewState
      v-else-if="localError && !items.length"
      kind="error"
      data-testid="goal-capsule-error"
    >
      <p class="max-w-64">{{ localError }}</p>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid="goal-capsule-retry"
        @click="load(true)"
      >
        {{ t('common.retry') }}
      </Button>
    </CapsulePreviewState>

    <CapsulePreviewState
      v-else-if="items.length === 0"
      kind="empty"
      :icon="Target"
      data-testid="goal-capsule-empty"
    >
      暂无活跃目标
    </CapsulePreviewState>

    <CapsulePreviewState v-if="localError && items.length" kind="error" layout="inline">
      <span>更新失败</span
      ><Button size="xs" variant="ghost" @click="load(true)">{{ t('common.retry') }}</Button>
    </CapsulePreviewState>
    <CapsulePreviewState v-else-if="isLoading && items.length" kind="refreshing"
      >更新中</CapsulePreviewState
    >
    <ul
      v-if="items.length"
      class="min-h-0 flex-1 space-y-1 overflow-y-auto py-1 pr-0.5"
      data-testid="goal-capsule-list"
    >
      <li v-for="goal in items" :key="goal.id">
        <Button
          variant="ghost"
          type="button"
          class="h-auto block w-full rounded-lg px-2 py-2 text-left transition-colors hover:bg-accent/55"
          :data-testid="'goal-capsule-item-' + goal.id"
          :data-keyboard-item="String(goal.id)"
          @click="$emit('select', String(goal.id))"
        >
          <div class="flex min-w-0 items-center justify-between gap-2">
            <p class="min-w-0 flex-1 truncate text-sm font-medium leading-4">
              {{ goal.name }}
            </p>
            <span
              v-if="goal.progress > 0"
              class="shrink-0 font-mono text-xs tabular-nums text-muted-foreground"
              :data-testid="'goal-capsule-progress-' + goal.id"
            >
              <AnimatedNumber :value="goal.progress" suffix="%" />
            </span>
          </div>

          <div
            v-if="goal.progress > 0"
            class="mt-1 h-1 overflow-hidden rounded-full bg-muted"
            aria-hidden="true"
          >
            <div
              class="h-full rounded-full bg-primary transition-[width] duration-300"
              :style="{ width: goal.progress + '%' }"
            />
          </div>

          <div
            v-if="goal.target || goal.keyResultCount > 0"
            class="mt-1 flex min-w-0 items-center gap-3 text-xs text-muted-foreground"
          >
            <span
              v-if="goal.target"
              class="flex min-w-0 items-center gap-1"
              role="img"
              :aria-label="targetAria(goal)"
              :title="targetAria(goal)"
              :data-testid="'goal-capsule-target-' + goal.id"
            >
              <CalendarDays class="h-3 w-3 shrink-0" aria-hidden="true" />
              <span class="truncate tabular-nums" aria-hidden="true">{{
                targetDigits(goal.target)
              }}</span>
            </span>
            <span
              v-if="goal.keyResultCount > 0"
              class="flex shrink-0 items-center gap-1"
              role="img"
              :aria-label="keyResultAria(goal)"
              :title="keyResultAria(goal)"
              :data-testid="'goal-capsule-kr-' + goal.id"
            >
              <ListChecks class="h-3 w-3 shrink-0" aria-hidden="true" />
              <span class="tabular-nums" aria-hidden="true">{{ goal.keyResultCount }}</span>
            </span>
          </div>
        </Button>
      </li>
    </ul>
  </CapsulePreviewShell>
</template>

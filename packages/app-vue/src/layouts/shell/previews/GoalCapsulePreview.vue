<script setup lang="ts">
/**
 * Goal capsule quick workspace.
 *
 * Keeps attention-oriented Goal context in the header: nearest targets first,
 * progress, target window, and KR count. Editing remains Goal-owned.
 */
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Target } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import {
  goalTimeframeEndBoundary,
  goalTimeframeLabel,
  type GoalHomeProgressItem,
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
const {
  goals: goalProgress,
  activeCount,
  isLoading,
  error,
  ensure,
  refresh,
} = useGoalHomeSummary();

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

function targetLabel(goal: GoalHomeProgressItem): string {
  return goal.target
    ? goalTimeframeLabel(goal.target, locale.value)
    : t('shell.goalWorkspace.noTarget');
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
    <CapsulePreviewHeader
      :title="t('nav.capsule.goal')"
      :subtitle="`最近更新的 ${items.length} 项 · 按目标期限排序`"
    >
      <template #actions>
        <span
          class="rounded-full bg-muted/70 px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground"
          data-testid="goal-capsule-count"
        >
          {{ isLoading && !items.length ? '—' : `活跃 ${activeCount}` }}
        </span>
      </template>
    </CapsulePreviewHeader>

    <CapsulePreviewState
      v-if="isLoading && items.length === 0"
      kind="loading"
      data-testid="goal-capsule-loading"
    >
      <div v-for="i in 3" :key="i" class="h-12 animate-pulse rounded-lg bg-muted/70" />
    </CapsulePreviewState>

    <CapsulePreviewState
      v-else-if="localError && !items.length"
      kind="error"
      data-testid="goal-capsule-error"
    >
      <p class="max-w-64 text-sm leading-4 text-muted-foreground">{{ localError }}</p>
      <Button
        type="button"
        variant="link"
        class="h-auto p-0 text-sm font-medium text-primary"
        data-testid="goal-capsule-retry"
        @click="load(true)"
      >
        {{ t('common.retry') }}
      </Button>
    </CapsulePreviewState>

    <CapsulePreviewState
      v-else-if="items.length === 0"
      kind="empty"
      data-testid="goal-capsule-empty"
    >
      <Target class="h-6 w-6 text-muted-foreground/45" />
      <p class="text-sm text-muted-foreground">暂无活跃目标</p>
    </CapsulePreviewState>

    <p v-if="localError && items.length" class="text-xs text-destructive">
      更新失败 <Button size="xs" @click="load(true)">{{ t('common.retry') }}</Button>
    </p>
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
            <span class="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
              {{ goal.progress }}%
            </span>
          </div>

          <div class="mt-1 h-1 overflow-hidden rounded-full bg-muted">
            <div
              class="h-full rounded-full bg-primary transition-[width] duration-300"
              :style="{ width: goal.progress + '%' }"
            />
          </div>

          <div
            class="mt-1 flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground"
          >
            <span class="min-w-0 truncate">{{ targetLabel(goal) }}</span>
            <span class="shrink-0">
              {{ t('shell.goalWorkspace.krCount', { count: goal.keyResultCount }) }}
            </span>
          </div>
        </Button>
      </li>
    </ul>
  </CapsulePreviewShell>
</template>

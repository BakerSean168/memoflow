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
import { CalendarDays, Check, ListChecks, Target } from '@lucide/vue';
import {
  AnimatedNumber,
  Button,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@memoflow/ui-vue-shadcn';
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
const DISPLAY_KR_LIMIT = 8;
const RING_RADIUS = 23;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function ringOffset(progress: number): number {
  const clamped = Math.max(0, Math.min(100, progress));
  return RING_CIRCUMFERENCE * (1 - clamped / 100);
}

function ringStrokeClass(progress: number): string {
  if (progress >= 100) return 'text-emerald-500';
  if (progress > 0) return 'text-primary';
  return 'text-muted-foreground/30';
}

function ringTextClass(progress: number): string {
  if (progress >= 100) return 'text-emerald-400';
  if (progress > 0) return 'text-primary';
  return 'text-muted-foreground';
}

function keyResultRatioText(goal: GoalHomeProgressItem): string {
  if (goal.completedKeyResultCount == null) return String(goal.keyResultCount);
  return `${goal.completedKeyResultCount}/${goal.keyResultCount}`;
}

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
      class="-mr-2.5 min-h-0 flex-1 divide-y divide-[hsl(var(--border-subtle)/0.45)] overflow-y-auto py-1 pr-2.5"
      data-testid="goal-capsule-list"
    >
      <li v-for="goal in items" :key="goal.id" class="py-1 first:pt-0 last:pb-0">
        <Button
          variant="ghost"
          class="flex h-auto w-full items-center justify-start gap-3.5 whitespace-normal rounded-lg px-2 py-2.5 text-left font-normal hover:bg-accent/55 focus-visible:ring-ring/60 active:scale-100"
          :data-testid="'goal-capsule-item-' + goal.id"
          :data-keyboard-item="String(goal.id)"
          @click="$emit('select', String(goal.id))"
        >
          <div class="relative flex size-14 shrink-0 items-center justify-center">
            <svg class="size-14 -rotate-90" viewBox="0 0 56 56" aria-hidden="true">
              <circle
                cx="28"
                cy="28"
                :r="RING_RADIUS"
                fill="none"
                stroke="currentColor"
                stroke-width="4"
                class="text-muted/60"
              />
              <circle
                cx="28"
                cy="28"
                :r="RING_RADIUS"
                fill="none"
                stroke="currentColor"
                stroke-width="4"
                stroke-linecap="round"
                :stroke-dasharray="RING_CIRCUMFERENCE"
                :stroke-dashoffset="ringOffset(goal.progress)"
                class="transition-[stroke-dashoffset] duration-300"
                :class="ringStrokeClass(goal.progress)"
              />
            </svg>
            <span
              class="absolute font-mono text-xs font-semibold leading-none tabular-nums"
              :class="ringTextClass(goal.progress)"
              :data-testid="'goal-capsule-progress-' + goal.id"
            >
              <AnimatedNumber :value="goal.progress" suffix="%" />
            </span>
          </div>

          <div class="min-w-0 flex-1">
            <div class="flex min-w-0 items-center justify-between gap-2">
              <p class="min-w-0 flex-1 truncate text-[13px] font-medium leading-5 text-foreground">
                {{ goal.name }}
              </p>

              <div
                v-if="goal.target || goal.keyResultCount > 0"
                class="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground"
              >
                <span
                  v-if="goal.target"
                  class="flex items-center gap-1 whitespace-nowrap"
                  role="img"
                  :aria-label="targetAria(goal)"
                  :title="targetAria(goal)"
                  :data-testid="'goal-capsule-target-' + goal.id"
                >
                  <CalendarDays class="h-3 w-3 shrink-0 text-sky-400/80" aria-hidden="true" />
                  <span class="tabular-nums" aria-hidden="true">{{
                    targetDigits(goal.target)
                  }}</span>
                </span>
                <span
                  v-if="goal.keyResultCount > 0"
                  class="flex items-center gap-1 whitespace-nowrap"
                  role="img"
                  :aria-label="keyResultAria(goal)"
                  :title="keyResultAria(goal)"
                  :data-testid="'goal-capsule-kr-' + goal.id"
                >
                  <ListChecks class="h-3 w-3 shrink-0 text-amber-400/80" aria-hidden="true" />
                  <span class="font-mono tabular-nums" aria-hidden="true">{{
                    keyResultRatioText(goal)
                  }}</span>
                </span>
              </div>
            </div>

            <TooltipProvider v-if="goal.keyResults?.length" :delay-duration="250">
              <ul
                class="mt-1.5 grid grid-cols-4 gap-x-2 gap-y-1.5"
                :data-testid="'goal-capsule-kr-list-' + goal.id"
              >
                <li
                  v-for="kr in goal.keyResults.slice(0, DISPLAY_KR_LIMIT)"
                  :key="kr.id"
                  class="min-w-0"
                >
                  <Tooltip>
                    <TooltipTrigger as-child>
                      <div class="flex min-w-0 items-center gap-1 text-[11px] leading-4">
                        <span
                          v-if="kr.isCompleted"
                          class="flex size-3 shrink-0 items-center justify-center rounded-full bg-emerald-500 text-emerald-950 shadow-[0_0_6px_rgba(16,185,129,0.45)]"
                          aria-hidden="true"
                        >
                          <Check class="size-2 stroke-[3]" />
                        </span>
                        <span
                          v-else
                          class="relative h-3 w-3 shrink-0 overflow-hidden rounded-full border"
                          :class="
                            kr.progress > 0
                              ? 'border-amber-400/75 bg-amber-500/10'
                              : 'border-muted-foreground/45 bg-transparent'
                          "
                          aria-hidden="true"
                        >
                          <span
                            v-if="kr.progress > 0"
                            class="absolute inset-x-0 bottom-0 bg-amber-400/85 transition-[height] duration-300"
                            :style="{ height: `${kr.progress}%` }"
                          />
                        </span>
                        <span
                          class="min-w-0 flex-1 truncate"
                          :class="
                            kr.isCompleted
                              ? 'font-medium text-emerald-400/90'
                              : 'text-muted-foreground'
                          "
                        >
                          {{ kr.title }}
                        </span>
                      </div>
                    </TooltipTrigger>
                    <TooltipContent side="top" class="text-xs">
                      {{ kr.title }} · {{ kr.progress }}%
                    </TooltipContent>
                  </Tooltip>
                </li>
                <li
                  v-if="goal.keyResultCount > DISPLAY_KR_LIMIT"
                  class="flex items-center text-[10px] text-muted-foreground/70"
                  :data-testid="'goal-capsule-kr-more-' + goal.id"
                >
                  +{{ goal.keyResultCount - DISPLAY_KR_LIMIT }} …
                </li>
              </ul>
            </TooltipProvider>
          </div>
        </Button>
      </li>
    </ul>
  </CapsulePreviewShell>
</template>

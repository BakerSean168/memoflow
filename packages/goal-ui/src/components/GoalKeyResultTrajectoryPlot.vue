<template>
  <div
    class="relative overflow-hidden border-t border-border/45"
    :class="readonly ? 'mt-2 flex min-h-32 flex-col pb-8' : 'mt-4 h-[14.5rem]'"
    :data-testid="readonly ? 'kr-trajectory-summary' : 'kr-trajectory-editor'"
  >
    <div
      v-if="unit && !readonly"
      class="pointer-events-none absolute left-1 top-3 z-10 text-[10px] font-medium tracking-wide text-muted-foreground/70"
      data-testid="kr-trajectory-unit"
    >
      {{ unit }}
    </div>

    <div
      :class="
        readonly
          ? size === 'inspect'
            ? 'relative order-2 h-40 w-full shrink-0'
            : 'relative order-2 h-28 w-full shrink-0'
          : 'pointer-events-none absolute inset-0 h-full w-full'
      "
      aria-hidden="true"
    >
      <svg
        class="pointer-events-none h-full w-full text-border"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <defs>
          <linearGradient :id="areaGradientId" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="currentColor" stop-opacity="0.24" />
            <stop offset="100%" stop-color="currentColor" stop-opacity="0" />
          </linearGradient>
        </defs>

        <line
          x1="7"
          y1="80"
          x2="93"
          y2="80"
          stroke="currentColor"
          stroke-width="0.34"
          opacity="0.72"
        />

        <path
          :d="realizedAreaPath"
          :class="isAchieved ? 'text-emerald-500' : 'text-primary'"
          :fill="`url(#${areaGradientId})`"
        />
        <path
          :d="realizedCurvePath"
          :class="isAchieved ? 'text-emerald-500' : 'text-primary'"
          fill="none"
          stroke="currentColor"
          stroke-width="1.9"
          stroke-linecap="round"
          vector-effect="non-scaling-stroke"
        />
        <path
          v-if="!isAchieved"
          :d="projectedCurvePath"
          :class="hasTarget ? 'text-foreground/42' : 'text-muted-foreground/25'"
          fill="none"
          stroke="currentColor"
          stroke-width="1.2"
          stroke-linecap="round"
          stroke-dasharray="4 4"
          vector-effect="non-scaling-stroke"
        />

        <line
          v-for="point in points"
          :key="'tick-' + point.x"
          :x1="point.x"
          y1="79"
          :x2="point.x"
          y2="81"
          stroke="currentColor"
          stroke-width="0.5"
          opacity="0.52"
        />
      </svg>

      <div v-if="readonly" class="pointer-events-none absolute inset-0">
        <span
          class="absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/75"
          :style="pointStyle(initialPoint)"
        />
        <span
          class="absolute h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full"
          :class="isAchieved ? 'bg-emerald-500/20' : 'bg-primary/20'"
          :style="pointStyle(currentPoint)"
        />
        <span
          class="absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full"
          :class="isAchieved ? 'bg-emerald-500' : 'bg-primary'"
          :style="pointStyle(currentPoint)"
        />
        <template v-if="!isAchieved">
          <span
            v-if="hasTarget"
            class="absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground/75"
            :style="pointStyle(targetPoint)"
          />
          <span
            v-else
            class="absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-dashed border-muted-foreground/55"
            :style="pointStyle(targetPoint)"
          />
        </template>
      </div>
    </div>

    <dl v-if="readonly" class="order-1 grid grid-cols-3 gap-2 py-1 text-center">
      <div>
        <dt class="text-[10px] font-medium text-muted-foreground">
          {{ t('goal.dialog.krTrajectoryStart') }}
        </dt>
        <dd class="break-words text-xs font-semibold tabular-nums" data-testid="kr-initial-value">
          {{ initialValue }}{{ unit ? ` ${unit}` : '' }}
        </dd>
      </div>
      <div>
        <dt class="text-[10px] font-medium text-primary/80">
          {{ t('goal.dialog.krTrajectoryCurrent') }}
        </dt>
        <dd>
          <Button
            type="button"
            variant="link"
            class="h-auto rounded-sm px-1 text-xs font-semibold tabular-nums text-primary underline decoration-dotted underline-offset-4"
            :data-testid="checkInTestId"
            :aria-label="
              checkInLabel ? `${checkInLabel}: ${currentValue}${unit ? ` ${unit}` : ''}` : undefined
            "
            :disabled="disabled"
            @click="emit('check-in')"
          >
            {{ currentValue }}{{ unit ? ` ${unit}` : '' }}
          </Button>
        </dd>
      </div>
      <div>
        <dt class="text-[10px] font-medium text-muted-foreground">
          {{ t('goal.dialog.krTrajectoryTarget') }}
        </dt>
        <dd class="break-words text-xs font-semibold tabular-nums" data-testid="kr-target-value">
          {{ hasTarget ? targetValue : '—' }}{{ unit && hasTarget ? ` ${unit}` : '' }}
        </dd>
      </div>
    </dl>

    <template v-else>
      <div
        class="group/value absolute z-10 -translate-x-1/2 -translate-y-full pb-2"
        :style="pointStyle(initialPoint)"
      >
        <label
          for="draft-kr-initial"
          class="mb-0.5 block text-center text-[10px] font-medium text-muted-foreground"
        >
          {{ t('goal.dialog.krInitialValue') }}
        </label>
        <Input
          id="draft-kr-initial"
          v-model.number="initialValue"
          type="number"
          inputmode="decimal"
          data-testid="draft-kr-initial-input"
          class="h-7 w-20 border-0 bg-transparent px-1.5 text-center text-sm font-semibold tabular-nums shadow-none ring-0 transition-colors hover:bg-[hsl(var(--hover)/0.62)] focus-visible:bg-[hsl(var(--surface-overlay)/0.82)] focus-visible:ring-1 focus-visible:ring-ring/30"
          :disabled="disabled"
        />
      </div>

      <div
        class="group/value absolute z-10 -translate-x-1/2 -translate-y-full pb-2"
        :style="pointStyle(currentPoint)"
      >
        <label
          for="draft-kr-current"
          class="mb-0.5 block text-center text-[10px] font-medium text-primary/80"
        >
          {{ t('goal.dialog.krCurrentValue') }}
        </label>
        <Input
          id="draft-kr-current"
          :readonly="currentReadonly"
          v-model.number="currentValue"
          type="number"
          inputmode="decimal"
          data-testid="draft-kr-current-input"
          class="h-7 w-20 border-0 bg-primary/[0.04] px-1.5 text-center text-sm font-semibold tabular-nums shadow-none ring-0 transition-colors hover:bg-primary/[0.08] focus-visible:bg-background/90 focus-visible:ring-1 focus-visible:ring-primary/30"
          :disabled="disabled"
        />
      </div>

      <div
        class="group/value absolute z-10 -translate-x-1/2 -translate-y-full pb-2"
        :style="pointStyle(targetPoint)"
        :data-target-state="hasTarget ? 'set' : 'unset'"
      >
        <label
          for="draft-kr-target"
          class="mb-0.5 block text-center text-[10px] font-medium"
          :class="hasTarget ? 'text-muted-foreground' : 'text-muted-foreground/55'"
        >
          {{ t('goal.dialog.krTargetValue') }}
        </label>
        <Input
          id="draft-kr-target"
          v-model.number="targetValue"
          type="number"
          inputmode="decimal"
          placeholder="—"
          data-testid="draft-kr-target-input"
          class="h-7 w-20 border-0 bg-transparent px-1.5 text-center text-sm font-semibold tabular-nums shadow-none ring-0 transition-colors placeholder:text-muted-foreground/50 hover:bg-[hsl(var(--hover)/0.62)] focus-visible:bg-[hsl(var(--surface-overlay)/0.82)] focus-visible:ring-1 focus-visible:ring-ring/30"
          :class="hasTarget ? 'text-foreground' : 'text-muted-foreground/60'"
          :disabled="disabled"
        />
      </div>
    </template>

    <div
      class="pointer-events-none absolute bottom-2 w-[28%] -translate-x-1/2 text-center"
      :class="isAchieved ? 'left-[18%]' : 'left-[14%]'"
    >
      <p v-if="!readonly" class="text-[10px] font-medium text-foreground/65">
        {{ t('goal.dialog.krTrajectoryStart') }}
      </p>
      <div class="mt-0.5 flex h-6 items-center justify-center">
        <p class="truncate text-[10px] tabular-nums text-muted-foreground/75">
          {{ startLabel }}
        </p>
      </div>
    </div>

    <div
      v-if="!isAchieved"
      class="pointer-events-none absolute bottom-2 left-1/2 w-[30%] -translate-x-1/2 text-center"
    >
      <p v-if="!readonly" class="text-[10px] font-medium text-primary/75">
        {{ t('goal.dialog.krTrajectoryCurrent') }}
      </p>
      <div class="mt-0.5 flex h-6 items-center justify-center">
        <p class="truncate text-[10px] tabular-nums text-muted-foreground/75">
          {{ currentLabel }}
        </p>
      </div>
    </div>

    <div
      class="absolute bottom-2 w-[32%] -translate-x-1/2 text-center"
      :class="isAchieved ? 'left-[82%]' : 'left-[84%]'"
    >
      <p
        v-if="!readonly"
        class="pointer-events-none text-[10px] font-medium"
        :class="hasTarget ? 'text-foreground/65' : 'text-muted-foreground/45'"
      >
        {{ t('goal.dialog.krTrajectoryTarget') }}
      </p>
      <div class="mt-0.5 flex h-6 items-center justify-center gap-1">
        <template v-if="isAchieved">
          <span class="truncate text-[10px] font-medium tabular-nums text-emerald-400">
            {{ currentLabel }}
          </span>
          <span
            v-if="completionNote"
            class="shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-medium text-emerald-400"
          >
            {{ completionNote }}
          </span>
        </template>
        <slot v-else name="target-label">
          <p
            class="pointer-events-none truncate text-[10px] tabular-nums"
            :class="hasTarget ? 'text-muted-foreground/75' : 'text-muted-foreground/45'"
          >
            {{ targetLabel }}
          </p>
        </slot>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { Input } from '@memoflow/ui-vue-shadcn';
import { Button } from '@memoflow/ui-vue-shadcn/components/ui/button';

const props = defineProps<{
  startLabel: string;
  currentLabel: string;
  targetLabel: string;
  unit: string;
  disabled?: boolean;
  currentReadonly?: boolean;
  readonly?: boolean;
  completed?: boolean;
  completionNote?: string | null;
  size?: 'compact' | 'inspect';
  checkInLabel?: string;
  checkInTestId?: string;
}>();

const isAchieved = computed(() => Boolean(props.readonly && props.completed));

const emit = defineEmits<{ 'check-in': [] }>();

const initialValue = defineModel<number>('initialValue', { required: true });
const currentValue = defineModel<number>('currentValue', { required: true });
const targetValue = defineModel<number | ''>('targetValue', { required: true });
const { t } = useI18n();

type ChartPoint = { x: number; y: number };

const hasTarget = computed(
  () => targetValue.value !== '' && Number.isFinite(Number(targetValue.value)),
);
const chartValues = computed(() => {
  const initial = finiteValue(initialValue.value, 0);
  const current = finiteValue(currentValue.value, initial);
  const target = hasTarget.value ? finiteValue(targetValue.value, current) : current;
  return { initial, current, target };
});

const verticalDomain = computed(() => {
  const values = hasTarget.value
    ? Object.values(chartValues.value)
    : [chartValues.value.initial, chartValues.value.current];
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (min === max) return { min: min - 1, max: max + 1 };
  const padding = Math.max((max - min) * 0.2, 0.5);
  return { min: min - padding, max: max + padding };
});

const initialPoint = computed<ChartPoint>(() => ({
  x: isAchieved.value ? 18 : 14,
  y: valueToY(chartValues.value.initial),
}));
const currentPoint = computed<ChartPoint>(() => ({
  x: isAchieved.value ? 82 : 50,
  y: valueToY(chartValues.value.current),
}));
const targetPoint = computed<ChartPoint>(() => ({
  x: 86,
  y: hasTarget.value ? valueToY(chartValues.value.target) : currentPoint.value.y,
}));
const points = computed(() =>
  isAchieved.value
    ? [initialPoint.value, currentPoint.value]
    : [initialPoint.value, currentPoint.value, targetPoint.value],
);
const areaGradientId = `kr-area-${useId()}`;

function smoothCurve(from: ChartPoint, to: ChartPoint): string {
  const midX = (from.x + to.x) / 2;
  return `M ${from.x} ${from.y} C ${midX} ${from.y}, ${midX} ${to.y}, ${to.x} ${to.y}`;
}

const realizedCurvePath = computed(() => smoothCurve(initialPoint.value, currentPoint.value));
const projectedCurvePath = computed(() => smoothCurve(currentPoint.value, targetPoint.value));
const realizedAreaPath = computed(() => {
  const from = initialPoint.value;
  const to = currentPoint.value;
  const midX = (from.x + to.x) / 2;
  return `M ${from.x} ${from.y} C ${midX} ${from.y}, ${midX} ${to.y}, ${to.x} ${to.y} L ${to.x} 80 L ${from.x} 80 Z`;
});

function finiteValue(value: number | '', fallback: number): number {
  if (value === '') return fallback;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function valueToY(value: number): number {
  const { min, max } = verticalDomain.value;
  const ratio = (value - min) / (max - min);
  return 66 - ratio * 36;
}

function pointStyle(point: ChartPoint): Record<string, string> {
  return {
    left: `${point.x}%`,
    top: `${point.y}%`,
  };
}
</script>

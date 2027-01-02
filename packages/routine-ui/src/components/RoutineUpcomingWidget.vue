<script setup lang="ts">
import { useRoutineUiHost } from '../routine-ui-host';
const routineHost = useRoutineUiHost();
const {
  ROUTINE_SERVICE_KEY,
  endOfDayMs,
  formatProductHm,
  productTimeRevision,
  startOfDayMs,
  useServerStateIdentityScope,
  useServerStateRuntime,
  useStrictInject,
} = routineHost;

import { computed, ref, watch } from 'vue';
import { ArrowRight, Repeat2 } from '@lucide/vue';
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  DEFAULT_LIST_AUTO_ANIMATE_OPTIONS,
  Skeleton,
  vAutoAnimate,
} from '@memoflow/ui-vue-shadcn';
import type { RoutineUpcomingOccurrence } from '@memoflow/routine-contracts';
import { useI18n } from 'vue-i18n';
import { useRoutineUpcomingInvalidation } from '../composables/useRoutineUpcomingInvalidation';
import { fetchRoutineUpcomingCached } from '../composables/routineUpcomingCache';

const props = withDefaults(defineProps<{ active?: boolean; maxItems?: number }>(), {
  active: true,
  maxItems: 6,
});

defineEmits<{ 'view-all': [] }>();

const { t } = useI18n();
const service = useStrictInject(ROUTINE_SERVICE_KEY, 'RoutineService');
const runtime = useServerStateRuntime();
const resolveIdentityScope = useServerStateIdentityScope();
const occurrences = ref<RoutineUpcomingOccurrence[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);
let loadGeneration = 0;

const visible = computed(() => occurrences.value.slice(0, props.maxItems));

async function load() {
  if (!props.active) return;
  const generation = ++loadGeneration;
  loading.value = true;
  error.value = null;
  const now = Date.now();
  try {
    const next = await fetchRoutineUpcomingCached(
      {
        queryClient: runtime.queryClient,
        identityScope: resolveIdentityScope(),
        service,
        start: startOfDayMs(now),
        end: endOfDayMs(now),
        limit: 100,
        includeElapsed: true,
      },
      routineHost,
    );
    if (generation !== loadGeneration) return;
    occurrences.value = next.filter(
      (occurrence) =>
        occurrence.intervalMs != null ||
        occurrence.occurrenceAt >= now ||
        occurrence.timingStatus === 'overdue' ||
        occurrence.timingStatus === 'due' ||
        occurrence.timingStatus === 'awaiting-completion',
    );
  } catch (cause) {
    if (generation !== loadGeneration) return;
    // Keep the last owner projection visible; only clear when nothing was loaded yet.
    if (occurrences.value.length === 0) occurrences.value = [];
    error.value = cause instanceof Error ? cause.message : t('common.operationFailed');
  } finally {
    if (generation === loadGeneration) loading.value = false;
  }
}

watch(
  [() => props.active, productTimeRevision],
  ([active]) => {
    if (active) void load();
    else loadGeneration += 1;
  },
  { immediate: true },
);

useRoutineUpcomingInvalidation(() => {
  void load();
});
</script>

<template>
  <Card
    class="rounded-xl border-transparent bg-[hsl(var(--surface-raised)/0.56)] shadow-[inset_0_0_0_1px_hsl(var(--border-subtle)/0.72),inset_0_1px_0_hsl(var(--foreground)/0.02)]"
    data-testid="routine-upcoming-widget"
  >
    <!-- 标题可截断、右侧数字与「查看全部」不换行：窄屏（尤其德语长文案）下
         标题行不会把卡片撑出视口（2027-01 手机端 X 轴横滚）。 -->
    <CardHeader class="flex min-w-0 flex-row items-center justify-between gap-2 px-3 pb-2 pt-3">
      <CardTitle
        class="flex min-w-0 items-center gap-2 truncate text-[13px] font-semibold text-foreground"
      >
        <Repeat2 class="h-3.5 w-3.5 shrink-0 text-[hsl(var(--foreground-subtle))]" />
        <span class="truncate">{{ t('routine.home.title') }}</span>
      </CardTitle>
      <div class="flex shrink-0 items-center gap-2 whitespace-nowrap">
        <span class="font-mono text-[11px] text-muted-foreground">{{ occurrences.length }}</span>
        <Button
          variant="ghost"
          size="sm"
          class="h-6 shrink-0 rounded-md px-1.5 text-[11px] text-[hsl(var(--foreground-subtle))] hover:bg-[hsl(var(--hover))] hover:text-foreground"
          @click="$emit('view-all')"
        >
          {{ t('routine.home.viewAll') }}
          <ArrowRight class="ml-1 h-3 w-3" />
        </Button>
      </div>
    </CardHeader>
    <CardContent class="px-3 pb-3">
      <div v-if="loading" class="space-y-3">
        <div v-for="i in 3" :key="i" class="flex items-center gap-2">
          <Skeleton class="h-8 w-12 rounded" />
          <Skeleton class="h-3 flex-1" />
        </div>
      </div>
      <p v-else-if="error && !occurrences.length" class="py-5 text-center text-xs text-destructive">
        {{ error }}
      </p>
      <div
        v-else-if="visible.length"
        v-auto-animate="DEFAULT_LIST_AUTO_ANIMATE_OPTIONS"
        class="space-y-1"
      >
        <p
          v-if="error"
          class="px-1.5 pb-1 text-[11px] text-destructive"
          data-testid="routine-upcoming-refresh-error"
        >
          {{ error }}
        </p>
        <div
          v-for="occurrence in visible"
          :key="occurrence.occurrenceKey"
          class="flex items-center gap-2 rounded-md px-1.5 py-1.5 transition-colors hover:bg-[hsl(var(--hover))]"
          data-testid="routine-upcoming-item"
        >
          <span class="w-12 shrink-0 font-mono text-xs font-medium text-foreground">
            <template v-if="occurrence.timingStatus === 'awaiting-completion'">{{
              t('routine.home.awaitingCompletion')
            }}</template>
            <template v-else-if="occurrence.timingStatus === 'local-runtime'">{{
              t('routine.home.localRuntime')
            }}</template>
            <template v-else-if="occurrence.timingStatus === 'overdue'">{{
              t('routine.home.overdue')
            }}</template>
            <template v-else-if="occurrence.timingStatus === 'due'">{{
              t('routine.home.due')
            }}</template>
            <template v-else>{{ formatProductHm(occurrence.occurrenceAt) }}</template>
          </span>
          <div class="min-w-0 flex-1">
            <p class="truncate text-xs font-medium text-foreground">
              {{ occurrence.title }}
              <span v-if="occurrence.intervalMs" class="text-muted-foreground">
                ·
                {{
                  t('routine.home.everyMinutes', { minutes: occurrence.intervalMs / 60_000 })
                }}</span
              >
            </p>
            <p v-if="occurrence.description" class="truncate text-[11px] text-muted-foreground">
              {{ occurrence.description }}
            </p>
          </div>
        </div>
      </div>
      <p v-else class="py-6 text-center text-xs text-muted-foreground">
        {{ t('routine.home.empty') }}
      </p>
    </CardContent>
  </Card>
</template>

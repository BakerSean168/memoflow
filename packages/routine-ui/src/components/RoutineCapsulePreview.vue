<template>
  <CapsulePreviewShell
    max-height="min(528px, calc(var(--reka-popover-content-available-height, 560px) - 40px))"
    data-testid="routine-capsule-preview"
    data-capsule-workspace="routine"
  >
    <CapsulePreviewHeader :title="t('routine.title')" :subtitle="`今日 · 待处理 ${pendingCount}`">
      <template #actions>
        <span class="text-xs tabular-nums text-muted-foreground"
          >{{ loading && !occurrences.length ? '—' : `已载入 ${occurrences.length} 项`
          }}{{ loading && occurrences.length ? ' · 更新中' : '' }}</span
        >
      </template>
    </CapsulePreviewHeader>
    <CapsulePreviewState v-if="loading && !occurrences.length" kind="loading">
      <div v-for="index in 4" :key="index" class="h-12 animate-pulse rounded-lg bg-muted" />
    </CapsulePreviewState>
    <div v-else class="min-h-0 flex-1 overflow-y-auto">
      <div v-if="error" role="alert" class="flex items-center gap-2 text-xs text-destructive">
        {{ occurrences.length ? '更新失败' : error }}
        <Button size="xs" variant="ghost" @click="load(true)">{{ t('common.retry') }}</Button>
      </div>
      <CapsulePreviewState v-if="!error && !occurrences.length" kind="empty"
        >今日暂无待发生例程</CapsulePreviewState
      >
      <p v-if="atLimit" class="text-xs text-muted-foreground">最多载入 500 项</p>
      <section v-for="group in groups" :key="group.title" class="mb-3 space-y-1">
        <p class="text-xs text-muted-foreground">{{ group.title }}</p>
        <div
          v-for="occurrence in group.rows"
          :key="occurrence.occurrenceKey"
          class="group flex items-start gap-2 rounded-lg p-2 hover:bg-accent"
          data-testid="routine-capsule-occurrence"
        >
          <Button
            variant="ghost"
            class="min-w-0 flex-1 justify-start whitespace-normal p-0 text-left"
            :aria-label="[occurrence.title, occurrence.description].filter(Boolean).join(' · ')"
            :title="[occurrence.title, occurrence.description].filter(Boolean).join(' · ')"
            :data-keyboard-item="occurrence.occurrenceKey"
            :data-testid="`routine-capsule-open-${occurrence.routineId}`"
            @click="emit('select', occurrence.routineId)"
          >
            <span class="w-20 shrink-0 text-xs tabular-nums">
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
            <span class="min-w-0 flex-1">
              <span class="block truncate text-sm">{{ occurrence.title }}</span>
              <span
                v-if="occurrence.description"
                class="mt-1 block truncate text-xs text-muted-foreground"
                >{{ occurrence.description }}</span
              >
              <span v-if="occurrence.intervalMs" class="block text-xs text-muted-foreground">{{
                t('routine.home.everyMinutes', { minutes: occurrence.intervalMs / 60000 })
              }}</span>
              <span
                v-if="occurrence.occurrenceKey === nextKey"
                class="text-xs text-muted-foreground"
                >下一次</span
              >
            </span>
          </Button>
          <Button
            size="xs"
            :title="t('routine.card.snooze30')"
            variant="ghost"
            class="shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 disabled:opacity-100"
            :disabled="mutatingRoutineId !== null"
            :aria-label="`${occurrence.title} · ${t('routine.card.snooze30')}`"
            @click="snoozeRoutine(occurrence.routineId)"
          >
            <Loader2
              v-if="mutatingRoutineId === occurrence.routineId"
              class="size-3 animate-spin"
            />
            {{ t('routine.card.snooze30') }}
          </Button>
        </div>
      </section>
    </div>
  </CapsulePreviewShell>
</template>

<script setup lang="ts">
import { routineUiHost } from '../routine-ui-host';
const {
  ROUTINE_SERVICE_KEY,
  endOfDayMs,
  formatProductHm,
  routineUpcomingQueryKeys,
  startOfDayMs,
  useServerStateIdentityScope,
  useServerStateRuntime,
  useStrictInject,
} = routineUiHost;
const { CapsulePreviewHeader, CapsulePreviewShell, CapsulePreviewState } = routineUiHost.components;

import { computed, onMounted, onScopeDispose, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Loader2 } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import type { RoutineUpcomingOccurrence } from '@memoflow/routine-contracts';

import { fetchRoutineUpcomingCached } from '../composables/routineUpcomingCache';
import { useRoutineUpcomingInvalidation } from '../composables/useRoutineUpcomingInvalidation';

const emit = defineEmits<{
  select: [routineId: string];
}>();
const { t } = useI18n();
const service = useStrictInject(ROUTINE_SERVICE_KEY, 'RoutineService');
const runtime = useServerStateRuntime();
const resolveIdentityScope = useServerStateIdentityScope();

const occurrences = ref<RoutineUpcomingOccurrence[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);
const mutatingRoutineId = ref<string | null>(null);

const atLimit = ref(false);
const clock = ref(Date.now());
const pendingCount = computed(
  () => occurrences.value.filter((row) => row.timingStatus === 'awaiting-completion').length,
);
const groups = computed(() =>
  [
    {
      title: '待处理',
      rows: occurrences.value.filter((row) => row.timingStatus === 'awaiting-completion'),
    },
    {
      title: '已到期',
      rows: occurrences.value.filter(
        (row) => row.timingStatus === 'overdue' || row.timingStatus === 'due',
      ),
    },
    {
      title: '接下来',
      rows: occurrences.value.filter(
        (row) =>
          row.timingStatus !== 'awaiting-completion' &&
          row.timingStatus !== 'overdue' &&
          row.timingStatus !== 'due',
      ),
    },
  ].filter((group) => group.rows.length),
);
const nextKey = computed(
  () =>
    occurrences.value.find(
      (row) => row.timingStatus === 'scheduled' && row.occurrenceAt >= clock.value,
    )?.occurrenceKey,
);
let request = 0;
function todayRange(now = Date.now()) {
  return { start: startOfDayMs(now), end: endOfDayMs(now), includeElapsed: true, limit: 500 };
}

function applyUpcoming(source: RoutineUpcomingOccurrence[], now = Date.now()): void {
  atLimit.value = source.length >= 500;
  occurrences.value = source
    .filter(
      (occurrence) =>
        occurrence.intervalMs != null ||
        occurrence.occurrenceAt >= now ||
        occurrence.timingStatus === 'overdue' ||
        occurrence.timingStatus === 'due' ||
        occurrence.timingStatus === 'awaiting-completion',
    )
    .sort(
      (a, b) => a.occurrenceAt - b.occurrenceAt || a.occurrenceKey.localeCompare(b.occurrenceKey),
    );
}

async function load(force = false): Promise<void> {
  const version = ++request;
  loading.value = true;
  error.value = null;
  const now = Date.now();
  const range = todayRange(now);
  try {
    const next = await fetchRoutineUpcomingCached({
      queryClient: runtime.queryClient,
      identityScope: resolveIdentityScope(),
      service,
      ...range,
      force,
    });
    if (version !== request) return;
    applyUpcoming(next, now);
  } catch (cause) {
    if (version !== request) return;
    error.value = t('common.operationFailed');
  } finally {
    if (version === request) loading.value = false;
  }
}

async function snoozeRoutine(routineId: string): Promise<void> {
  if (mutatingRoutineId.value) return;
  const until = Date.now() + 30 * 60_000;
  mutatingRoutineId.value = routineId;
  error.value = null;
  try {
    const result = await service.setTemporaryOverride(routineId, {
      snoozeUntil: until,
      expiresAt: until,
      reason: 'Routine capsule quick workspace: snooze 30 minutes',
      source: 'user',
    });
    if (!result.ok) {
      error.value = t('common.operationFailed');
      return;
    }
    // Route the committed override through the owner authority; the subscription below
    // re-reads this range (and every other mounted consumer does the same).
    await runtime.dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: resolveIdentityScope(),
      source: 'mutation',
    });
  } catch {
    error.value = t('common.operationFailed');
  } finally {
    mutatingRoutineId.value = null;
  }
}

const initialRange = todayRange();
const cachedOccurrences = runtime.queryClient.getQueryData<RoutineUpcomingOccurrence[]>(
  routineUpcomingQueryKeys.range(
    resolveIdentityScope(),
    initialRange.start,
    initialRange.end,
    initialRange.limit,
  ),
);
if (cachedOccurrences) applyUpcoming(cachedOccurrences);

useRoutineUpcomingInvalidation(() => {
  void load();
});

watch(resolveIdentityScope, () => {
  occurrences.value = [];
  void load();
});
const tick = setInterval(() => {
  clock.value = Date.now();
  void load();
}, 60_000);
onScopeDispose(() => {
  request++;
  clearInterval(tick);
});
onMounted(() => {
  void load();
});
</script>

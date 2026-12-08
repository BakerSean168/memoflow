<template>
  <CapsulePreviewShell
    max-height="min(528px, calc(var(--reka-popover-content-available-height, 560px) - 40px))"
    data-testid="routine-capsule-preview"
    data-capsule-workspace="routine"
  >
    <CapsulePreviewHeader :title="t('routine.title')">
      <template #subtitle>
        <span
          class="inline-flex items-center"
          role="img"
          :aria-label="t('routine.capsule.today')"
          :title="t('routine.capsule.today')"
        >
          <CalendarDays class="h-3 w-3" aria-hidden="true" />
        </span>
      </template>
      <template v-if="pendingCount > 0" #summary>
        <span
          class="inline-flex items-center gap-1"
          role="img"
          :aria-label="t('routine.capsule.pendingCount', { count: pendingCount })"
          :title="t('routine.capsule.pendingCount', { count: pendingCount })"
          data-testid="routine-capsule-pending"
        >
          <Bell class="h-3 w-3" aria-hidden="true" />
          <span class="tabular-nums" aria-hidden="true">{{ pendingCount }}</span>
        </span>
      </template>
    </CapsulePreviewHeader>
    <CapsulePreviewState v-if="loading && !occurrences.length" kind="loading" />
    <div v-else class="min-h-0 flex-1 overflow-y-auto">
      <CapsulePreviewState
        v-if="error"
        kind="error"
        :layout="occurrences.length ? 'inline' : 'center'"
      >
        <span>{{ occurrences.length ? '更新失败' : error }}</span>
        <Button size="xs" variant="ghost" @click="load(true)">{{ t('common.retry') }}</Button>
      </CapsulePreviewState>
      <CapsulePreviewState v-else-if="loading" kind="refreshing">更新中</CapsulePreviewState>
      <CapsulePreviewState v-if="!error && !occurrences.length" kind="empty"
        >今日暂无待发生例程</CapsulePreviewState
      >
      <CapsulePreviewState v-if="atLimit" kind="warning">最多载入 500 项</CapsulePreviewState>
      <section
        v-for="group in groups"
        :key="group.kind"
        class="mb-3 space-y-1"
        :data-testid="`routine-capsule-group-${group.kind}`"
      >
        <p
          class="flex items-center gap-1 text-xs tabular-nums text-muted-foreground"
          role="img"
          :aria-label="groupAria(group)"
          :title="groupAria(group)"
        >
          <component :is="GROUP_ICONS[group.kind]" class="h-3 w-3 shrink-0" aria-hidden="true" />
          <span aria-hidden="true">{{ group.rows.length }}</span>
        </p>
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
            <span
              class="flex w-20 shrink-0 items-center gap-1 text-xs tabular-nums"
              role="img"
              :aria-label="leftLabel(occurrence)"
              :title="leftLabel(occurrence)"
            >
              <component :is="leftIcon(occurrence)" class="h-3 w-3 shrink-0" aria-hidden="true" />
              <span v-if="leftDigits(occurrence)" aria-hidden="true">{{
                leftDigits(occurrence)
              }}</span>
            </span>
            <span class="min-w-0 flex-1">
              <span class="block truncate text-sm">{{ occurrence.title }}</span>
              <span
                v-if="occurrence.intervalMs"
                class="flex items-center gap-1 text-xs text-muted-foreground"
                role="img"
                :aria-label="
                  t('routine.home.everyMinutes', { minutes: occurrence.intervalMs / 60000 })
                "
                :title="t('routine.home.everyMinutes', { minutes: occurrence.intervalMs / 60000 })"
              >
                <Repeat class="h-3 w-3 shrink-0" aria-hidden="true" />
                <span class="tabular-nums" aria-hidden="true">{{
                  occurrence.intervalMs / 60000
                }}</span>
              </span>
              <span
                v-else-if="occurrence.occurrenceKey === nextKey"
                class="inline-flex text-xs text-muted-foreground"
                role="img"
                :aria-label="t('routine.capsule.next')"
                :title="t('routine.capsule.next')"
              >
                <Clock class="h-3 w-3" aria-hidden="true" />
              </span>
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

import { computed, onMounted, onScopeDispose, ref, watch, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  Bell,
  CalendarClock,
  CalendarDays,
  CircleAlert,
  Clock,
  Loader2,
  Repeat,
  Timer,
} from '@lucide/vue';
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
const GROUP_ICONS: Record<'pending' | 'expired' | 'upcoming', Component> = {
  pending: Bell,
  expired: CircleAlert,
  upcoming: CalendarClock,
};
const groups = computed(() =>
  [
    {
      kind: 'pending' as const,
      ariaKey: 'routine.capsule.pending',
      rows: occurrences.value.filter((row) => row.timingStatus === 'awaiting-completion'),
    },
    {
      kind: 'expired' as const,
      ariaKey: 'routine.capsule.expired',
      rows: occurrences.value.filter(
        (row) => row.timingStatus === 'overdue' || row.timingStatus === 'due',
      ),
    },
    {
      kind: 'upcoming' as const,
      ariaKey: 'routine.capsule.upcoming',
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
function groupAria(group: { ariaKey: string; rows: unknown[] }): string {
  return `${t(group.ariaKey)} ${group.rows.length}`;
}
function leftIcon(occurrence: RoutineUpcomingOccurrence): Component {
  switch (occurrence.timingStatus) {
    case 'awaiting-completion':
    case 'due':
      return Bell;
    case 'local-runtime':
      return Timer;
    case 'overdue':
      return CircleAlert;
    default:
      return Clock;
  }
}
function leftLabel(occurrence: RoutineUpcomingOccurrence): string {
  switch (occurrence.timingStatus) {
    case 'awaiting-completion':
      return t('routine.home.awaitingCompletion');
    case 'local-runtime':
      return t('routine.home.localRuntime');
    case 'overdue':
      return t('routine.home.overdue');
    case 'due':
      return t('routine.home.due');
    default:
      return formatProductHm(occurrence.occurrenceAt);
  }
}
function leftDigits(occurrence: RoutineUpcomingOccurrence): string | null {
  return leftIcon(occurrence) === Clock ? formatProductHm(occurrence.occurrenceAt) : null;
}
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
  } catch {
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

<template>
  <CapsulePreviewShell
    max-height="min(528px, calc(var(--reka-popover-content-available-height, 560px) - 40px))"
    data-testid="routine-capsule-preview"
    data-capsule-workspace="routine"
  >
    <CapsulePreviewHeader :title="t('routine.title')" />
    <CapsulePreviewState v-if="loading && !occurrences.length" kind="loading" />
    <div v-else class="-mr-2.5 min-h-0 flex-1 overflow-y-auto scrollbar-gutter-stable pr-2.5">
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
        v-auto-animate="DEFAULT_LIST_AUTO_ANIMATE_OPTIONS"
        class="mb-3 space-y-1 border-t border-[hsl(var(--border-subtle)/0.5)] pt-3 first:border-t-0 first:pt-0 last:mb-0"
        :data-testid="`routine-capsule-group-${group.kind}`"
      >
        <p
          class="flex items-center gap-1.5 px-1.5 py-0.5 text-xs tabular-nums"
          role="img"
          :aria-label="groupAria(group)"
          :title="groupAria(group)"
        >
          <component
            :is="GROUP_ICONS[group.kind]"
            class="h-3.5 w-3.5 shrink-0"
            :class="GROUP_HEADER_CLASSES[group.kind].icon"
            aria-hidden="true"
          />
          <span :class="GROUP_HEADER_CLASSES[group.kind].label" aria-hidden="true">{{
            t(group.ariaKey)
          }}</span>
          <AnimatedNumber
            :value="group.rows.length"
            :class="GROUP_HEADER_CLASSES[group.kind].count"
            aria-hidden="true"
          />
        </p>
        <div
          v-for="occurrence in group.rows"
          :key="occurrence.occurrenceKey"
          class="routine-capsule-row group flex min-w-0 h-9 items-center gap-2 rounded-lg px-2 hover:bg-accent"
          data-testid="routine-capsule-occurrence"
        >
          <Button
            variant="ghost"
            class="flex h-8 min-w-0 flex-1 items-center justify-start gap-2 whitespace-nowrap p-0 text-left"
            :aria-label="[occurrence.title, occurrence.description].filter(Boolean).join(' · ')"
            :title="[occurrence.title, occurrence.description].filter(Boolean).join(' · ')"
            :data-keyboard-item="occurrence.occurrenceKey"
            :data-testid="`routine-capsule-open-${occurrence.routineId}`"
            @click="emit('select', occurrence.routineId)"
          >
            <span
              v-if="occurrence.timingStatus === 'overdue'"
              class="flex shrink-0 items-center text-destructive"
              role="img"
              :aria-label="leftLabel(occurrence)"
              :title="leftLabel(occurrence)"
            >
              <CircleAlert class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            </span>
            <span class="min-w-0 flex-1 truncate text-[13px] font-medium">{{
              occurrence.title
            }}</span>
          </Button>
          <div class="grid shrink-0 place-items-center">
            <div
              v-if="occurrence.intervalMs || leftDigits(occurrence)"
              class="routine-capsule-meta col-start-1 row-start-1 flex items-center gap-2 justify-self-end text-xs text-muted-foreground transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 [@media(hover:none)]:opacity-0 motion-reduce:transition-none"
            >
              <span
                v-if="occurrence.intervalMs"
                class="flex items-center gap-1"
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
                v-if="occurrence.intervalMs"
                class="flex items-center gap-1 tabular-nums"
                :class="leftToneClass(occurrence)"
                role="img"
                :aria-label="intervalClockText(occurrence)"
                :title="intervalClockText(occurrence)"
              >
                <Clock class="h-3 w-3 shrink-0" aria-hidden="true" />
                <span aria-hidden="true">{{ intervalClockText(occurrence) }}</span>
              </span>
              <span
                v-else-if="leftDigits(occurrence)"
                class="flex items-center gap-1 tabular-nums"
                role="img"
                :aria-label="leftLabel(occurrence)"
                :title="leftLabel(occurrence)"
              >
                <Clock class="h-3 w-3 shrink-0" aria-hidden="true" />
                <span aria-hidden="true">{{ leftDigits(occurrence) }}</span>
              </span>
            </div>
            <div
              class="routine-capsule-actions col-start-1 row-start-1 justify-self-end opacity-0 pointer-events-none transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 motion-reduce:transition-none"
            >
              <SnoozeMenu
                :disabled="mutatingRoutineId !== null"
                @snooze="snoozeRoutine(occurrence, $event)"
              />
            </div>
          </div>
        </div>
      </section>
    </div>
  </CapsulePreviewShell>
</template>

<script setup lang="ts">
import {
  AnimatedNumber,
  DEFAULT_LIST_AUTO_ANIMATE_OPTIONS,
  SnoozeMenu,
  vAutoAnimate,
} from '@memoflow/ui-vue-shadcn';
import { useRoutineUiHost } from '../routine-ui-host';
const routineHost = useRoutineUiHost();
const {
  ROUTINE_SERVICE_KEY,
  endOfDayMs,
  formatProductHm,
  routineUpcomingQueryKeys,
  startOfDayMs,
  useServerStateIdentityScope,
  useServerStateRuntime,
  useStrictInject,
} = routineHost;
const { CapsulePreviewHeader, CapsulePreviewShell, CapsulePreviewState } = routineHost.components;

import { computed, onMounted, onScopeDispose, ref, watch, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import { Bell, CalendarClock, CircleAlert, Clock, Repeat, Timer } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import type { RoutineUpcomingOccurrence } from '@memoflow/routine-contracts';

import { fetchRoutineUpcomingCached } from '../composables/routineUpcomingCache';
import { isRoutinePending } from '../composables/routinePending';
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
const GROUP_ICONS: Record<'pending' | 'upcoming', Component> = {
  pending: Bell,
  upcoming: CalendarClock,
};
// Due status belongs to a reminder occurrence, not the enabled Routine
// definition. Grouping shares the badge's isRoutinePending projection.
const groups = computed(() =>
  [
    {
      kind: 'pending' as const,
      ariaKey: 'routine.capsule.pending',
      rows: occurrences.value.filter(isRoutinePending),
    },
    {
      kind: 'upcoming' as const,
      ariaKey: 'routine.capsule.upcoming',
      rows: occurrences.value.filter((row) => !isRoutinePending(row)),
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
const GROUP_HEADER_CLASSES: Record<
  'pending' | 'upcoming',
  { icon: string; label: string; count: string }
> = {
  pending: {
    icon: 'text-warning',
    label: 'text-warning/95 font-medium',
    count: 'rounded-full bg-warning/15 px-1.5 py-0.5 text-[10px] font-semibold text-warning',
  },
  upcoming: {
    icon: 'text-info',
    label: 'text-foreground/85 font-medium',
    count: 'rounded-full bg-info/12 px-1.5 py-0.5 text-[10px] font-medium text-info',
  },
};
function leftToneClass(occurrence: RoutineUpcomingOccurrence): string {
  switch (occurrence.timingStatus) {
    case 'overdue':
      return 'text-destructive';
    case 'awaiting-completion':
    case 'due':
      return 'text-warning';
    case 'local-runtime':
      return 'text-success';
    default:
      return 'text-muted-foreground';
  }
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
function intervalClockText(occurrence: RoutineUpcomingOccurrence): string {
  if (isRoutinePending(occurrence)) return t('routine.capsule.pending');
  if (occurrence.timingStatus === 'local-runtime') return t('routine.home.localRuntime');
  return formatProductHm(occurrence.occurrenceAt);
}
let request = 0;
function todayRange(now = Date.now()) {
  return {
    start: startOfDayMs(now),
    end: endOfDayMs(now),
    includeElapsed: true,
    limit: 500,
  };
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
    const next = await fetchRoutineUpcomingCached(
      {
        queryClient: runtime.queryClient,
        identityScope: resolveIdentityScope(),
        service,
        ...range,
        force,
      },
      routineHost,
    );
    if (version !== request) return;
    applyUpcoming(next, now);
  } catch {
    if (version !== request) return;
    error.value = t('common.operationFailed');
  } finally {
    if (version === request) loading.value = false;
  }
}

async function snoozeRoutine(
  occurrence: RoutineUpcomingOccurrence,
  durationMs: number,
): Promise<void> {
  if (mutatingRoutineId.value) return;
  // Bind the snooze to this exact occurrence: snoozing yesterday's reminder
  // must not re-present today's, and snoozing a not-yet-due reminder delays
  // that occurrence instead of dropping it.
  const until = Math.max(Date.now() + durationMs, occurrence.occurrenceAt + durationMs);
  mutatingRoutineId.value = occurrence.routineId;
  error.value = null;
  try {
    const result = await service.setTemporaryOverride(occurrence.routineId, {
      snoozeUntil: until,
      snoozeOccurrence: {
        occurrenceKey: occurrence.occurrenceKey,
        dueAt: occurrence.occurrenceAt,
      },
      expiresAt: until,
      reason: 'Routine capsule quick workspace: snooze',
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

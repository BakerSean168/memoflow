<script setup lang="ts">
import { computed, onMounted, ref, watch, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  Calendar,
  CalendarClock,
  CalendarDays,
  CircleAlert,
  Clock,
  ListTodo,
  Repeat2,
  Target,
  Timer,
} from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import {
  calendarEventSourceLabel,
  deriveScheduleCapsuleGroups,
  formatCapsuleTime,
  toLocalDateKey,
  type CalendarEventItem,
  type ScheduleCapsuleGroupKind,
  type ScheduleCapsuleGroupRow,
  useCalendarView,
} from '@memoflow/schedule-ui';
import { useScheduleUiHost } from '@memoflow/schedule-ui/host';
import {
  CapsulePreviewHeader,
  CapsulePreviewShell,
  CapsulePreviewState,
} from '../../../shared/components';
import { useScheduleCapsuleClock } from '../useScheduleCapsuleClock';

const emit = defineEmits<{
  select: [event: CalendarEventItem];
}>();

const { t } = useI18n();
const scheduleHost = useScheduleUiHost();
const calendar = useCalendarView();
const {
  accessDenied,
  hasLoaded,
  hasReadError,
  isRefreshing,
  noIdentity,
  partialFailure,
  sourceLimitReached,
} = calendar;
const requested = ref(false);
const nowMs = useScheduleCapsuleClock();

const GROUP_TITLE_KEYS: Record<ScheduleCapsuleGroupKind, string> = {
  'all-day': 'shell.schedule.groupAllDay',
  'in-progress': 'shell.schedule.groupInProgress',
  upcoming: 'shell.schedule.groupUpcoming',
};
// Icon vocabulary shared by the four quick panels: calendar = all-day,
// stopwatch = running now, calendar-clock = upcoming.
const GROUP_ICONS: Record<ScheduleCapsuleGroupKind, Component> = {
  'all-day': CalendarDays,
  'in-progress': Timer,
  upcoming: CalendarClock,
};
const SOURCE_ICONS: Record<CalendarEventItem['source'], Component> = {
  schedule: Calendar,
  task: ListTodo,
  goal: Target,
  routine: Repeat2,
};

const groups = computed(() =>
  deriveScheduleCapsuleGroups(
    calendar.projections.value,
    calendar.capsuleEvents.value,
    nowMs.value,
    scheduleHost,
  ),
);
const loadedCount = computed(() =>
  groups.value.reduce((count, group) => count + group.rows.length, 0),
);
const todayKey = computed(() => toLocalDateKey(nowMs.value, scheduleHost));
const initialLoading = computed(
  () => !hasLoaded.value && (!requested.value || calendar.isLoading.value),
);
const unavailable = computed(
  () => !hasLoaded.value && hasReadError.value && !calendar.isLoading.value,
);
const showsEmpty = computed(
  () => hasLoaded.value && !loadedCount.value && !hasReadError.value && !sourceLimitReached.value,
);

function dateDigits(dayKey: string): string {
  return dayKey.slice(5).replace('-', '/');
}

/** Visible time column: clock digits only; day markers become MM/DD digits. */
function timeDigits(row: ScheduleCapsuleGroupRow): string[] {
  const { projection } = row;
  if (projection.allDay) return [];

  const start = Number(projection.start);
  const startKey = toLocalDateKey(start, scheduleHost);
  const startLabel =
    startKey < todayKey.value
      ? `${dateDigits(startKey)} ${formatCapsuleTime(start, scheduleHost)}`
      : formatCapsuleTime(start, scheduleHost);
  if (projection.end == null) return [startLabel];

  const end = Number(projection.end);
  const endKey = toLocalDateKey(end, scheduleHost);
  const endLabel =
    endKey > todayKey.value
      ? `${dateDigits(endKey)} ${formatCapsuleTime(end, scheduleHost)}`
      : formatCapsuleTime(end, scheduleHost);

  // Cross-day intervals keep the day marker on its own line so the 80 px column fits.
  if (startKey !== todayKey.value || endKey !== todayKey.value) {
    return [startLabel, endLabel];
  }
  return [`${startLabel}–${endLabel}`];
}

/** Accessible time text; the visible layer only carries icons and digits. */
function timeAria(row: ScheduleCapsuleGroupRow): string {
  if (row.projection.allDay) return t('shell.schedule.groupAllDay');

  const { projection } = row;
  const start = Number(projection.start);
  const startKey = toLocalDateKey(start, scheduleHost);
  const startLabel =
    startKey < todayKey.value
      ? `${t('shell.schedule.yesterday')} ${formatCapsuleTime(start, scheduleHost)}`
      : formatCapsuleTime(start, scheduleHost);
  if (projection.end == null) return startLabel;

  const end = Number(projection.end);
  const endKey = toLocalDateKey(end, scheduleHost);
  const endLabel =
    endKey > todayKey.value
      ? `${t('shell.schedule.tomorrow')} ${formatCapsuleTime(end, scheduleHost)}`
      : formatCapsuleTime(end, scheduleHost);
  return startKey === todayKey.value && endKey === todayKey.value
    ? `${startLabel}–${endLabel}`
    : `${startLabel} ${endLabel}`;
}

function groupAria(group: { kind: ScheduleCapsuleGroupKind; rows: unknown[] }): string {
  return `${t(GROUP_TITLE_KEYS[group.kind])} ${group.rows.length}`;
}

const GROUP_HEADER_CLASSES: Record<
  ScheduleCapsuleGroupKind,
  { icon: string; label: string; count: string }
> = {
  'all-day': {
    icon: 'text-tone-violet',
    label: 'text-foreground/85 font-medium',
    count: 'rounded-full bg-tone-violet/12 px-1.5 py-0.5 text-[10px] font-medium text-tone-violet',
  },
  'in-progress': {
    icon: 'text-success',
    label: 'text-success/95 font-medium',
    count: 'rounded-full bg-success/15 px-1.5 py-0.5 text-[10px] font-semibold text-success',
  },
  upcoming: {
    icon: 'text-info',
    label: 'text-foreground/85 font-medium',
    count: 'rounded-full bg-info/12 px-1.5 py-0.5 text-[10px] font-medium text-info',
  },
};

interface RowMeta {
  key: string;
  icon: Component;
  label: string;
}

function rowMeta(row: ScheduleCapsuleGroupRow, groupKind: ScheduleCapsuleGroupKind): RowMeta[] {
  const items: RowMeta[] = [
    {
      key: `source-${row.event.source}`,
      icon: SOURCE_ICONS[row.event.source],
      label: calendarEventSourceLabel(row.event.source, t),
    },
  ];
  if (row.event.hasConflict) {
    items.push({
      key: 'conflict',
      icon: CircleAlert,
      label: t('shell.schedule.conflict'),
    });
  }
  if (groupKind === 'upcoming' && row.isNext) {
    items.push({
      key: 'next',
      icon: Clock,
      label: t('shell.schedule.nextItem'),
    });
  }
  return items;
}

async function load(): Promise<void> {
  requested.value = true;
  await calendar.ensureTodayLoaded(nowMs.value);
}

async function retry(): Promise<void> {
  requested.value = true;
  try {
    await calendar.retryCurrentRange(nowMs.value);
  } catch {
    // The read state already carries the failure; retry stays available.
  }
}

// Shared clock with the badge: grouping rolls at time boundaries and the
// today window rolls at midnight while the preview stays open.
watch(nowMs, () => {
  void calendar.ensureTodayLoaded(nowMs.value);
});

onMounted(() => {
  void load();
});
</script>

<template>
  <CapsulePreviewShell
    max-height="min(528px, calc(var(--reka-popover-content-available-height, 100vh) - 40px))"
    data-testid="schedule-capsule-preview"
    data-capsule-workspace="schedule"
  >
    <CapsulePreviewHeader :title="t('nav.schedule')" />

    <div class="-mr-2.5 min-h-0 flex-1 overflow-y-auto scrollbar-gutter-stable pr-2.5">
      <CapsulePreviewState v-if="noIdentity" kind="info" data-testid="schedule-capsule-no-identity">
        <p class="text-xs text-muted-foreground">{{ t('shell.schedule.loginToView') }}</p>
      </CapsulePreviewState>

      <CapsulePreviewState
        v-else-if="accessDenied"
        kind="info"
        data-testid="schedule-capsule-access-denied"
      >
        <p class="text-xs text-muted-foreground">{{ t('shell.schedule.noPermission') }}</p>
      </CapsulePreviewState>

      <CapsulePreviewState
        v-else-if="initialLoading"
        kind="loading"
        data-testid="schedule-capsule-loading"
      />

      <CapsulePreviewState
        v-else-if="unavailable || !hasLoaded"
        kind="error"
        data-testid="schedule-capsule-unavailable"
      >
        <p class="text-xs text-muted-foreground">{{ t('shell.schedule.unavailable') }}</p>
        <Button size="xs" variant="ghost" data-testid="schedule-capsule-retry" @click="retry">
          {{ t('common.retry') }}
        </Button>
      </CapsulePreviewState>

      <template v-else>
        <CapsulePreviewState
          v-if="isRefreshing"
          kind="refreshing"
          layout="inline"
          data-testid="schedule-capsule-refreshing"
        >
          {{ t('shell.schedule.refreshing') }}
        </CapsulePreviewState>
        <CapsulePreviewState
          v-else-if="partialFailure"
          kind="warning"
          layout="inline"
          data-testid="schedule-capsule-partial-error"
        >
          <span>{{ t('shell.schedule.partialSourcesFailed') }}</span>
          <Button size="xs" variant="ghost" data-testid="schedule-capsule-retry" @click="retry">
            {{ t('common.retry') }}
          </Button>
        </CapsulePreviewState>
        <CapsulePreviewState
          v-else-if="hasReadError"
          kind="error"
          layout="inline"
          data-testid="schedule-capsule-refresh-error"
        >
          <span>{{ t('shell.schedule.refreshFailed') }}</span>
          <Button size="xs" variant="ghost" data-testid="schedule-capsule-retry" @click="retry">
            {{ t('common.retry') }}
          </Button>
        </CapsulePreviewState>
        <CapsulePreviewState
          v-if="sourceLimitReached"
          kind="warning"
          layout="inline"
          data-testid="schedule-capsule-limit"
        >
          {{ t('shell.schedule.sourceLimit') }}
        </CapsulePreviewState>

        <CapsulePreviewState v-if="showsEmpty" kind="empty" data-testid="schedule-capsule-empty">
          {{ t('shell.schedule.emptyToday') }}
        </CapsulePreviewState>

        <div v-else-if="loadedCount" class="space-y-3 p-1">
          <section
            v-for="group in groups"
            :key="group.kind"
            class="space-y-1 border-t border-[hsl(var(--border-subtle)/0.5)] pt-3 first:border-t-0 first:pt-0"
            :data-testid="`schedule-capsule-group-${group.kind}`"
          >
            <p
              class="flex items-center gap-1.5 px-1.5 py-0.5 text-xs tabular-nums"
              role="img"
              :aria-label="groupAria(group)"
              :title="groupAria(group)"
              :data-testid="`schedule-capsule-group-count-${group.kind}`"
            >
              <component
                :is="GROUP_ICONS[group.kind]"
                class="h-3.5 w-3.5 shrink-0"
                :class="GROUP_HEADER_CLASSES[group.kind].icon"
                aria-hidden="true"
              />
              <span :class="GROUP_HEADER_CLASSES[group.kind].label" aria-hidden="true">{{
                t(GROUP_TITLE_KEYS[group.kind])
              }}</span>
              <span :class="GROUP_HEADER_CLASSES[group.kind].count" aria-hidden="true">{{
                group.rows.length
              }}</span>
            </p>
            <button
              v-for="row in group.rows"
              :key="row.event.id"
              type="button"
              class="flex w-full items-center gap-2 rounded-lg p-2 text-left transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/60"
              :data-testid="`schedule-capsule-event-${row.event.id}`"
              :data-keyboard-item="row.event.id"
              :title="row.event.title"
              @click="emit('select', row.event)"
            >
              <span
                class="inline-flex shrink-0 text-muted-foreground"
                role="img"
                :aria-label="calendarEventSourceLabel(row.event.source, t)"
                :title="calendarEventSourceLabel(row.event.source, t)"
                data-testid="schedule-capsule-meta"
              >
                <component
                  :is="SOURCE_ICONS[row.event.source]"
                  class="h-3.5 w-3.5"
                  aria-hidden="true"
                />
              </span>
              <span class="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                {{ row.event.title }}
              </span>
              <span
                v-if="!row.projection.allDay || row.event.hasConflict"
                class="flex shrink-0 items-center gap-1.5"
              >
                <span
                  v-if="!row.projection.allDay && timeDigits(row).length"
                  class="flex items-center gap-1 whitespace-nowrap text-xs tabular-nums"
                  :class="group.kind === 'in-progress' ? 'text-success' : 'text-muted-foreground'"
                  data-testid="schedule-capsule-time"
                  role="img"
                  :aria-label="timeAria(row)"
                  :title="timeAria(row)"
                >
                  <Clock class="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span class="flex min-w-0 flex-col" aria-hidden="true">
                    <span v-for="line in timeDigits(row)" :key="line" class="block truncate">{{
                      line
                    }}</span>
                  </span>
                </span>
                <span
                  v-if="row.event.hasConflict"
                  class="inline-flex text-destructive"
                  role="img"
                  :aria-label="t('shell.schedule.conflict')"
                  :title="t('shell.schedule.conflict')"
                  data-testid="schedule-capsule-meta"
                >
                  <CircleAlert class="h-3.5 w-3.5" aria-hidden="true" />
                </span>
              </span>
            </button>
          </section>
        </div>
      </template>
    </div>
  </CapsulePreviewShell>
</template>

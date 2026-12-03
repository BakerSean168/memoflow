<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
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
import {
  CapsulePreviewHeader,
  CapsulePreviewShell,
  CapsulePreviewState,
} from '../../../shared/components';

const emit = defineEmits<{
  select: [event: CalendarEventItem];
}>();

const { t } = useI18n();
const calendar = useCalendarView();
const isLoading = ref(false);
const nowMs = ref(Date.now());

const GROUP_TITLE_KEYS: Record<ScheduleCapsuleGroupKind, string> = {
  'all-day': 'shell.schedule.groupAllDay',
  'in-progress': 'shell.schedule.groupInProgress',
  upcoming: 'shell.schedule.groupUpcoming',
};

const groups = computed(() =>
  deriveScheduleCapsuleGroups(
    calendar.projections.value,
    calendar.capsuleEvents.value,
    nowMs.value,
  ).map((group) => ({ ...group, title: t(GROUP_TITLE_KEYS[group.kind]) })),
);
const loadedCount = computed(() =>
  groups.value.reduce((count, group) => count + group.rows.length, 0),
);
const todayKey = computed(() => toLocalDateKey(nowMs.value));

function timeLines(row: ScheduleCapsuleGroupRow): string[] {
  const { projection } = row;
  if (projection.allDay) return [t('shell.schedule.groupAllDay')];

  const start = Number(projection.start);
  const startKey = toLocalDateKey(start);
  const startLabel =
    startKey < todayKey.value
      ? `${t('shell.schedule.yesterday')} ${formatCapsuleTime(start)}`
      : formatCapsuleTime(start);
  if (projection.end == null) return [startLabel];

  const end = Number(projection.end);
  const endKey = toLocalDateKey(end);
  const endLabel =
    endKey > todayKey.value
      ? `${t('shell.schedule.tomorrow')} ${formatCapsuleTime(end)}`
      : formatCapsuleTime(end);

  // Cross-day intervals keep the day marker on its own line so the 80 px column fits.
  if (startKey !== todayKey.value || endKey !== todayKey.value) {
    return [startLabel, endLabel];
  }
  return [`${startLabel}–${endLabel}`];
}

function rowMeta(row: ScheduleCapsuleGroupRow, groupKind: ScheduleCapsuleGroupKind): string {
  const parts = [calendarEventSourceLabel(row.event.source, t)];
  if (row.event.hasConflict) parts.push(t('shell.schedule.conflict'));
  if (groupKind === 'upcoming' && row.isNext) parts.push(t('shell.schedule.nextItem'));
  return parts.join(' · ');
}

async function load(): Promise<void> {
  isLoading.value = true;
  nowMs.value = Date.now();
  try {
    await calendar.ensureTodayLoaded(nowMs.value);
  } finally {
    isLoading.value = false;
  }
}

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
    <CapsulePreviewHeader :title="t('nav.schedule')" :subtitle="t('shell.schedule.today')">
      <template #actions>
        <span class="text-xs tabular-nums" data-testid="schedule-capsule-count">
          {{ t('shell.schedule.loadedCount', { count: loadedCount }) }}
        </span>
      </template>
    </CapsulePreviewHeader>

    <div class="min-h-0 flex-1 overflow-y-auto">
      <CapsulePreviewState v-if="isLoading" kind="loading" data-testid="schedule-capsule-loading">
        <div class="h-10 animate-pulse rounded-lg bg-muted/70" />
        <div class="h-10 animate-pulse rounded-lg bg-muted/50" />
        <div class="h-10 animate-pulse rounded-lg bg-muted/50" />
        <div class="h-10 animate-pulse rounded-lg bg-muted/50" />
      </CapsulePreviewState>

      <CapsulePreviewState
        v-else-if="!loadedCount"
        kind="empty"
        data-testid="schedule-capsule-empty"
      >
        <p class="text-xs text-muted-foreground">{{ t('shell.schedule.emptyToday') }}</p>
      </CapsulePreviewState>

      <div v-else class="space-y-3 p-1">
        <section
          v-for="group in groups"
          :key="group.kind"
          :data-testid="`schedule-capsule-group-${group.kind}`"
        >
          <p class="px-1 text-xs text-muted-foreground">
            {{ group.title }} {{ group.rows.length }}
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
              class="w-20 shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground"
              data-testid="schedule-capsule-time"
            >
              <span v-for="line in timeLines(row)" :key="line" class="block">{{ line }}</span>
            </span>
            <span class="min-w-0 flex-1 truncate text-sm text-foreground">
              {{ row.event.title }}
            </span>
            <span class="shrink-0 text-xs text-muted-foreground">
              {{ rowMeta(row, group.kind) }}
            </span>
          </button>
        </section>
      </div>
    </div>
  </CapsulePreviewShell>
</template>

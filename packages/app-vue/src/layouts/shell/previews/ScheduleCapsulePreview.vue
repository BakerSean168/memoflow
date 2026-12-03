<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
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
const initialLoading = computed(
  () => !hasLoaded.value && (!requested.value || calendar.isLoading.value),
);
const unavailable = computed(
  () => !hasLoaded.value && hasReadError.value && !calendar.isLoading.value,
);
const showsEmpty = computed(
  () => hasLoaded.value && !loadedCount.value && !hasReadError.value && !sourceLimitReached.value,
);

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
  requested.value = true;
  nowMs.value = Date.now();
  await calendar.ensureTodayLoaded(nowMs.value);
}

async function retry(): Promise<void> {
  requested.value = true;
  nowMs.value = Date.now();
  try {
    await calendar.retryCurrentRange(nowMs.value);
  } catch {
    // The read state already carries the failure; retry stays available.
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
        <span v-if="hasLoaded" class="text-xs tabular-nums" data-testid="schedule-capsule-count">
          {{ t('shell.schedule.loadedCount', { count: loadedCount }) }}
        </span>
        <span
          v-else
          class="text-xs tabular-nums text-muted-foreground/60"
          data-testid="schedule-capsule-count"
          aria-hidden="true"
        >
          —
        </span>
      </template>
    </CapsulePreviewHeader>

    <div class="min-h-0 flex-1 overflow-y-auto">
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
      >
        <div class="h-10 animate-pulse rounded-lg bg-muted/70" />
        <div class="h-10 animate-pulse rounded-lg bg-muted/50" />
        <div class="h-10 animate-pulse rounded-lg bg-muted/50" />
        <div class="h-10 animate-pulse rounded-lg bg-muted/50" />
      </CapsulePreviewState>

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
        <div
          v-if="isRefreshing"
          class="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground"
          role="status"
          data-testid="schedule-capsule-refreshing"
        >
          {{ t('shell.schedule.refreshing') }}
        </div>
        <div
          v-else-if="partialFailure"
          class="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground"
          role="alert"
          data-testid="schedule-capsule-partial-error"
        >
          <span>{{ t('shell.schedule.partialSourcesFailed') }}</span>
          <Button size="xs" variant="ghost" data-testid="schedule-capsule-retry" @click="retry">
            {{ t('common.retry') }}
          </Button>
        </div>
        <div
          v-else-if="hasReadError"
          class="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground"
          role="alert"
          data-testid="schedule-capsule-refresh-error"
        >
          <span>{{ t('shell.schedule.refreshFailed') }}</span>
          <Button size="xs" variant="ghost" data-testid="schedule-capsule-retry" @click="retry">
            {{ t('common.retry') }}
          </Button>
        </div>
        <div
          v-if="sourceLimitReached"
          class="px-2 py-1 text-xs text-muted-foreground"
          role="status"
          data-testid="schedule-capsule-limit"
        >
          {{ t('shell.schedule.sourceLimit') }}
        </div>

        <CapsulePreviewState v-if="showsEmpty" kind="empty" data-testid="schedule-capsule-empty">
          <p class="text-xs text-muted-foreground">{{ t('shell.schedule.emptyToday') }}</p>
        </CapsulePreviewState>

        <div v-else-if="loadedCount" class="space-y-3 p-1">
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
      </template>
    </div>
  </CapsulePreviewShell>
</template>

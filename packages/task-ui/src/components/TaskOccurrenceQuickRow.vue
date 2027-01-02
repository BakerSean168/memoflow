<template>
  <article
    class="group task-row task-completion-shell rounded-lg transition-colors hover:bg-[hsl(var(--hover)/0.55)] focus-within:bg-[hsl(var(--hover)/0.55)]"
    :class="{
      'opacity-60': terminal && occurrence.status !== 'Completed',
      'task-completion-shell--leaving': completionPhase === 'leaving',
    }"
    :data-testid="`task-compact-occurrence-${occurrence.id}`"
    :data-task-occurrence-id="occurrence.id"
    :data-task-status="occurrence.status"
    :data-completion-phase="completionPhase ?? undefined"
  >
    <div v-auto-animate="DEFAULT_LIST_AUTO_ANIMATE_OPTIONS" class="task-completion-shell__inner">
      <div class="min-h-10 px-2 py-1.5">
        <div class="flex min-w-0 items-center gap-2">
          <TooltipProvider :delay-duration="300">
            <Tooltip>
              <TooltipTrigger as-child>
                <button
                  type="button"
                  class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                  :class="checkButtonToneClass"
                  :disabled="mutationDisabled"
                  :aria-label="completeActionLabel"
                  :data-testid="`task-compact-complete-${occurrence.id}`"
                  @click.stop="toggleComplete"
                >
                  <Loader2 v-if="busy" class="h-4 w-4 animate-spin" />
                  <CircleCheck
                    v-else-if="occurrence.status === 'Completed'"
                    class="h-4 w-4 text-success"
                    :class="{ 'task-check-pop': Boolean(completionPhase) }"
                  />
                  <Circle v-else class="h-4 w-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">{{ completeActionLabel }}</TooltipContent>
            </Tooltip>
          </TooltipProvider>

          <button
            type="button"
            class="flex h-6 min-w-0 flex-1 items-center rounded-sm text-left text-[13px] font-medium leading-none text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/60"
            :aria-label="template.name"
            :data-keyboard-item="String(occurrence.id)"
            @click="emit('open-plan', String(template.id))"
          >
            <span
              class="task-strike-text truncate leading-5"
              :class="{
                'task-strike-text--done': occurrence.status === 'Completed',
                'task-strike-text--animate':
                  occurrence.status === 'Completed' && Boolean(completionPhase),
                'task-strike-text--restore': completionPhase === 'restoring',
              }"
            >
              {{ template.name }}
            </span>
          </button>

          <div class="grid min-w-0 shrink-0 items-center justify-items-end">
            <span
              v-if="compact"
              class="task-row-time col-start-1 row-start-1 flex h-6 min-w-12 items-center justify-end gap-1 whitespace-nowrap font-mono text-[11px] leading-none tabular-nums"
              :class="[
                overdue && !terminal ? 'text-destructive/85' : 'text-muted-foreground',
                { 'task-row-time--replaceable': !terminal },
              ]"
              role="img"
              :aria-label="timeLabel"
              :title="timeLabel"
              :data-testid="`task-compact-time-${occurrence.id}`"
            >
              <CalendarDays v-if="allDay" class="h-3 w-3 shrink-0" aria-hidden="true" />
              <Clock v-else class="h-3 w-3 shrink-0" aria-hidden="true" />
              <span aria-hidden="true">{{ timeLabel }}</span>
            </span>
            <span
              v-else
              class="task-row-time col-start-1 row-start-1 flex h-6 min-w-12 items-center justify-end whitespace-nowrap font-mono text-[11px] leading-none tabular-nums"
              :class="[
                overdue && !terminal ? 'text-destructive/85' : 'text-muted-foreground',
                { 'task-row-time--replaceable': !terminal },
              ]"
              :data-testid="`task-compact-time-${occurrence.id}`"
            >
              {{ timeLabel }}
            </span>

            <div
              v-if="!terminal"
              class="task-row-actions col-start-1 row-start-1 z-10 flex h-6 items-center justify-end gap-1"
              :data-testid="`task-compact-action-slot-${occurrence.id}`"
            >
              <TooltipProvider :delay-duration="300">
                <Tooltip>
                  <TooltipTrigger as-child>
                    <button
                      type="button"
                      class="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-[hsl(var(--hover))] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                      :disabled="mutationDisabled"
                      :aria-label="t('task.occurrence.markMissed')"
                      :data-testid="`task-compact-missed-${occurrence.id}`"
                      @click.stop="requestOutcome('missed')"
                    >
                      <ClockAlert class="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{{
                    t('task.occurrence.tooltip.markMissed')
                  }}</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger as-child>
                    <button
                      type="button"
                      class="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-[hsl(var(--hover))] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                      :disabled="mutationDisabled"
                      :aria-label="t('task.action.skip')"
                      :data-testid="`task-compact-skip-${occurrence.id}`"
                      @click.stop="requestOutcome('skip')"
                    >
                      <SkipForward class="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{{
                    t('task.occurrence.tooltip.skip')
                  }}</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
          </div>
        </div>

        <span
          v-if="occurrence.status === 'Missed' || occurrence.status === 'Skipped'"
          class="block pl-8 text-[10px] text-muted-foreground"
        >
          <span
            v-if="compact"
            class="inline-flex"
            role="img"
            :aria-label="terminalStatusLabel"
            :title="terminalStatusLabel"
          >
            <CircleX v-if="occurrence.status === 'Missed'" class="h-3 w-3" aria-hidden="true" />
            <CircleSlash v-else class="h-3 w-3" aria-hidden="true" />
          </span>
          <template v-else>{{ terminalStatusLabel }}</template>
        </span>

        <div
          v-if="occurrence.checklistState.length"
          class="mt-1 flex min-w-0 items-center justify-between gap-2 pl-8 pr-1"
        >
          <label
            v-if="!checklistOpen && currentChecklistItem"
            class="flex min-w-0 flex-1 cursor-pointer items-center gap-2 overflow-hidden rounded px-1 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-[hsl(var(--hover)/0.45)] hover:text-foreground"
            @click.stop
          >
            <Checkbox
              :model-value="currentChecklistItem.completed"
              :disabled="mutationDisabled"
              :aria-label="currentChecklistItem.titleSnapshot"
              :data-testid="`task-compact-checklist-inline-${currentChecklistItem.definitionId}`"
              @update:model-value="
                !mutationDisabled &&
                emit(
                  'checklist-change',
                  String(occurrence.id),
                  currentChecklistItem.definitionId,
                  Boolean($event),
                  occurrence.version,
                )
              "
            />
            <span class="min-w-0 flex-1 truncate">{{ currentChecklistItem.titleSnapshot }}</span>
          </label>
          <span
            v-else-if="!checklistOpen"
            class="flex min-w-0 flex-1 items-center gap-1 overflow-hidden px-1 text-[11px] text-success/85"
          >
            <CircleCheck class="h-3 w-3 shrink-0" aria-hidden="true" />
            <span class="truncate">{{ t('task.checklist.title') }}</span>
          </span>
          <span v-else class="px-1 text-[11px] font-medium text-muted-foreground">
            {{ t('task.checklist.title') }}
          </span>

          <button
            type="button"
            class="flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-[hsl(var(--hover)/0.55)] hover:text-foreground"
            :aria-expanded="checklistOpen"
            :aria-label="compact ? checklistAria : undefined"
            :title="compact ? checklistAria : undefined"
            :data-testid="`task-compact-checklist-toggle-${occurrence.id}`"
            @click.stop="toggleChecklist"
          >
            <ListChecks class="h-3 w-3 shrink-0" aria-hidden="true" />
            <span class="font-mono tabular-nums" aria-hidden="true">
              {{ checklistCompleted }}/{{ occurrence.checklistState.length }}
            </span>
            <ChevronRight
              class="h-3 w-3 shrink-0 transition-transform duration-150"
              :class="{ 'rotate-90': checklistOpen }"
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      <div
        v-if="checklistOpen && occurrence.checklistState.length"
        ref="checklistContainerRef"
        class="ml-8 mr-2 max-h-36 overflow-y-auto scrollbar-gutter-stable border-l border-[hsl(var(--border-subtle))] pb-1.5 pl-2 pr-1"
        :data-testid="`task-compact-checklist-${occurrence.id}`"
      >
        <label
          v-for="item in occurrence.checklistState"
          :key="item.definitionId"
          :data-active-checklist-item="
            currentChecklistItem?.definitionId === item.definitionId ? 'true' : undefined
          "
          class="flex min-w-0 items-center gap-2 rounded px-1 py-1 text-[11px] hover:bg-[hsl(var(--hover)/0.5)]"
        >
          <Checkbox
            :model-value="item.completed"
            :disabled="mutationDisabled"
            :aria-label="item.titleSnapshot"
            :data-testid="`task-compact-checklist-item-${item.definitionId}`"
            @update:model-value="
              !mutationDisabled &&
              emit(
                'checklist-change',
                String(occurrence.id),
                item.definitionId,
                Boolean($event),
                occurrence.version,
              )
            "
          />
          <span
            class="task-strike-text min-w-0 flex-1 truncate"
            :class="{ 'task-strike-text--done task-strike-text--animate': item.completed }"
          >
            {{ item.titleSnapshot }}
          </span>
        </label>
      </div>
    </div>
  </article>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  Checkbox,
  DEFAULT_LIST_AUTO_ANIMATE_OPTIONS,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  vAutoAnimate,
} from '@memoflow/ui-vue-shadcn';
import {
  CalendarDays,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleSlash,
  CircleX,
  Clock,
  ClockAlert,
  ListChecks,
  Loader2,
  SkipForward,
} from '@lucide/vue';
import { ImportanceLevel } from '@memoflow/shared-primitives';
import type { TaskOccurrenceClientDTO, TaskPlanClientDTO } from '@memoflow/task-contracts';
import type { TaskCompletionAnimationPhase } from '../composables/useTaskCompletionTransition';
import '../styles/task-completion-motion.css';

const props = defineProps<{
  occurrence: TaskOccurrenceClientDTO;
  template: TaskPlanClientDTO;
  busy?: boolean;
  disabled?: boolean;
  /** Capsule chrome: status and metadata render as icons with digits. */
  compact?: boolean;
  overdue?: boolean;
  completionPhase?: TaskCompletionAnimationPhase | null;
}>();

const emit = defineEmits<{
  'open-plan': [planId: string];
  complete: [occurrenceId: string];
  uncomplete: [occurrenceId: string];
  skip: [occurrenceId: string];
  missed: [occurrenceId: string];
  'checklist-change': [
    occurrenceId: string,
    definitionId: string,
    completed: boolean,
    expectedVersion: number,
  ];
}>();

const { t } = useI18n();
const checklistOpen = ref(false);
const checklistContainerRef = ref<HTMLElement | null>(null);
const mutationDisabled = computed(() => props.busy || props.disabled);
const currentChecklistItem = computed(
  () => props.occurrence.checklistState.find((item) => !item.completed) ?? null,
);

async function toggleChecklist(): Promise<void> {
  checklistOpen.value = !checklistOpen.value;
  if (!checklistOpen.value) return;
  await nextTick();
  const active = checklistContainerRef.value?.querySelector<HTMLElement>(
    '[data-active-checklist-item="true"]',
  );
  active?.scrollIntoView?.({ block: 'nearest' });
}

const terminal = computed(
  () =>
    props.occurrence.status === 'Completed' ||
    props.occurrence.status === 'Skipped' ||
    props.occurrence.status === 'Missed',
);

const checkButtonToneClass = computed(() => {
  if (props.occurrence.status === 'Completed') {
    return 'text-success hover:bg-[hsl(var(--hover))]';
  }
  if (terminal.value) {
    return 'text-muted-foreground hover:bg-[hsl(var(--hover))] hover:text-foreground';
  }
  switch (props.template.importance) {
    case ImportanceLevel.Vital:
      return 'text-destructive bg-destructive/10 hover:bg-destructive/20 hover:text-destructive/80';
    case ImportanceLevel.Important:
      return 'text-warning bg-warning/10 hover:bg-warning/20 hover:text-warning/80';
    default:
      return 'text-muted-foreground hover:bg-[hsl(var(--hover))] hover:text-foreground';
  }
});

const checklistCompleted = computed(
  () => props.occurrence.checklistState.filter((item) => item.completed).length,
);

const timeLabel = computed(() => {
  const timing = props.occurrence.scheduleSnapshot.timing;
  if (timing.kind === 'At') return timing.time;
  if (timing.kind === 'Window') return timing.start;
  return t('task.timeConfig.allDay');
});
const allDay = computed(() => props.occurrence.scheduleSnapshot.timing.kind === 'AllDay');
const terminalStatusLabel = computed(() =>
  props.occurrence.status === 'Missed'
    ? t('task.occurrence.status.missed')
    : t('task.occurrence.status.skipped'),
);
// One pure-icon action on the quick/capsule row needs the same discoverability
// as the shared row; the Missed/Skip entries already carry text menu labels.
const completeActionLabel = computed(() =>
  props.occurrence.status === 'Completed'
    ? t('task.action.undoComplete')
    : t('task.action.complete'),
);
const checklistAria = computed(() =>
  t('task.capsule.checklistCount', {
    done: checklistCompleted.value,
    total: props.occurrence.checklistState.length,
  }),
);

function requestOutcome(action: 'missed' | 'skip'): void {
  if (mutationDisabled.value || terminal.value) return;
  if (action === 'missed') emit('missed', String(props.occurrence.id));
  else emit('skip', String(props.occurrence.id));
}

function toggleComplete(): void {
  if (mutationDisabled.value) return;
  if (props.occurrence.status === 'Completed') {
    emit('uncomplete', String(props.occurrence.id));
    return;
  }
  emit('complete', String(props.occurrence.id));
}
</script>

<style scoped>
/* Same grid cell and height for time metadata and quick actions; no reflow on hover. */
.task-row-actions {
  opacity: 0;
  pointer-events: none;
  transition: opacity 120ms ease;
}
.task-row-time--replaceable {
  transition: opacity 120ms ease;
}
.task-row:hover .task-row-actions,
.task-row:focus-within .task-row-actions {
  opacity: 1;
  pointer-events: auto;
}
.task-row:hover .task-row-time--replaceable,
.task-row:focus-within .task-row-time--replaceable {
  opacity: 0;
}
@media (hover: none) {
  .task-row-actions {
    opacity: 1;
    pointer-events: auto;
  }
  .task-row-time--replaceable {
    opacity: 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .task-row-actions,
  .task-row-time--replaceable {
    transition: none;
  }
}
</style>

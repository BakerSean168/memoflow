<template>
  <article
    class="group task-completion-shell rounded-lg transition-colors hover:bg-[hsl(var(--hover)/0.55)]"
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
      <div class="min-h-10 px-1.5 py-1.5">
        <div class="flex min-w-0 items-center gap-2">
          <TooltipProvider :delay-duration="300">
            <Tooltip>
              <TooltipTrigger as-child>
                <button
                  type="button"
                  class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-[hsl(var(--hover))] hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                  :disabled="mutationDisabled"
                  :aria-label="completeActionLabel"
                  :data-testid="`task-compact-complete-${occurrence.id}`"
                  @click.stop="toggleComplete"
                >
                  <Loader2 v-if="busy" class="h-4 w-4 animate-spin" />
                  <CircleCheck
                    v-else-if="occurrence.status === 'Completed'"
                    class="h-4 w-4 text-emerald-500"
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
            class="min-w-0 flex-1 truncate rounded-sm text-left text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/60"
            :aria-label="template.name"
            :data-keyboard-item="String(occurrence.id)"
            @click="emit('open-plan', String(template.id))"
          >
            <span
              class="task-strike-text truncate"
              :class="{
                'task-strike-text--done': occurrence.status === 'Completed',
                'task-strike-text--animate':
                  occurrence.status === 'Completed' && Boolean(completionPhase),
              }"
            >
              {{ template.name }}
            </span>
          </button>

          <div class="flex shrink-0 items-center gap-2">
            <span
              v-if="compact"
              class="flex w-12 shrink-0 items-center justify-end gap-1 font-mono text-[10px] tabular-nums text-muted-foreground"
              role="img"
              :aria-label="timeLabel"
              :title="timeLabel"
              :data-testid="`task-compact-time-${occurrence.id}`"
            >
              <CalendarDays v-if="allDay" class="h-3 w-3 shrink-0" aria-hidden="true" />
              <Clock v-else class="h-3 w-3 shrink-0" aria-hidden="true" />
              <span v-if="!allDay" aria-hidden="true">{{ timeLabel }}</span>
            </span>
            <span
              v-else
              class="w-12 shrink-0 text-right font-mono text-[10px] tabular-nums text-muted-foreground"
              :data-testid="`task-compact-time-${occurrence.id}`"
            >
              {{ timeLabel }}
            </span>

            <div
              class="flex h-6 w-6 shrink-0 items-center justify-center"
              :data-testid="`task-compact-action-slot-${occurrence.id}`"
            >
              <DropdownMenu v-if="!terminal">
                <DropdownMenuTrigger as-child>
                  <button
                    type="button"
                    class="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
                    :disabled="mutationDisabled"
                    :aria-label="t('task.management.moreActions')"
                  >
                    <MoreHorizontal class="h-3.5 w-3.5" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    :disabled="mutationDisabled"
                    @select="requestOutcome('missed')"
                    >{{ t('task.occurrence.markMissed') }}</DropdownMenuItem
                  >
                  <DropdownMenuItem :disabled="mutationDisabled" @select="requestOutcome('skip')">{{
                    t('task.action.skip')
                  }}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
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
          class="mt-0.5 flex min-w-0 items-center justify-between gap-2 pl-8"
        >
          <button
            type="button"
            class="flex min-w-0 items-center gap-1 rounded px-0.5 text-[10px] text-muted-foreground transition-colors hover:text-foreground"
            :aria-expanded="checklistOpen"
            :aria-label="compact ? checklistAria : undefined"
            :title="compact ? checklistAria : undefined"
            :data-testid="`task-compact-checklist-toggle-${occurrence.id}`"
            @click.stop="checklistOpen = !checklistOpen"
          >
            <ChevronRight
              class="h-3 w-3 shrink-0 transition-transform"
              :class="{ 'rotate-90': checklistOpen }"
            />
            <template v-if="compact">
              <ListChecks class="h-3 w-3 shrink-0" aria-hidden="true" />
              <span class="font-mono tabular-nums" aria-hidden="true">
                {{ checklistCompleted }}/{{ occurrence.checklistState.length }}
              </span>
            </template>
            <span v-else>
              {{ t('task.checklist.title') }} {{ checklistCompleted }}/{{
                occurrence.checklistState.length
              }}
            </span>
          </button>
        </div>
      </div>

      <div
        v-if="checklistOpen && occurrence.checklistState.length"
        class="ml-8 mr-2 border-l border-[hsl(var(--border-subtle))] pb-1.5 pl-2"
        :data-testid="`task-compact-checklist-${occurrence.id}`"
      >
        <label
          v-for="item in occurrence.checklistState"
          :key="item.definitionId"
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
            class="min-w-0 flex-1 truncate"
            :class="{ 'line-through text-muted-foreground': item.completed }"
          >
            {{ item.titleSnapshot }}
          </span>
        </label>
      </div>
    </div>
  </article>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  Checkbox,
  DEFAULT_LIST_AUTO_ANIMATE_OPTIONS,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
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
  ListChecks,
  Loader2,
  MoreHorizontal,
} from '@lucide/vue';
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
const mutationDisabled = computed(() => props.busy || props.disabled);

const terminal = computed(
  () =>
    props.occurrence.status === 'Completed' ||
    props.occurrence.status === 'Skipped' ||
    props.occurrence.status === 'Missed',
);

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

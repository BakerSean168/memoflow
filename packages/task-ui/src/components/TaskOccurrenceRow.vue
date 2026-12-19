<template>
  <article
    class="group task-completion-shell border-b border-[hsl(var(--border-subtle))] last:border-b-0"
    :class="{ 'task-completion-shell--leaving': completionPhase === 'leaving' }"
    data-testid="task-occurrence-row"
    :data-occurrence-id="occurrence.id"
    :data-occurrence-status="occurrence.status"
    :data-completion-phase="completionPhase ?? undefined"
  >
    <div class="task-completion-shell__inner">
      <div class="flex min-h-14 items-center gap-2 px-2 py-2 pr-3 @md/panel:px-3">
        <TooltipProvider :delay-duration="300">
          <Tooltip v-if="occurrence.status !== 'Completed'">
            <TooltipTrigger as-child>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                class="h-8 w-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
                :disabled="busy"
                :aria-label="t('task.action.complete')"
                data-testid="task-occurrence-complete"
                @click.stop="emit('complete', String(occurrence.id))"
              >
                <Circle class="h-4 w-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{{ t('task.action.complete') }}</TooltipContent>
          </Tooltip>
          <Tooltip v-else>
            <TooltipTrigger as-child>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                class="h-8 w-8 shrink-0 rounded-full text-foreground"
                :disabled="busy"
                :aria-label="t('task.action.undoComplete')"
                data-testid="task-occurrence-uncomplete"
                @click.stop="emit('uncomplete', String(occurrence.id))"
              >
                <CircleCheck
                  class="h-4 w-4 text-success"
                  :class="{ 'task-check-pop': Boolean(completionPhase) }"
                />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{{ t('task.action.undoComplete') }}</TooltipContent>
          </Tooltip>
        </TooltipProvider>

        <button
          type="button"
          class="min-w-0 flex-1 rounded-sm text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring/60"
          :aria-label="
            t(inspect ? 'task.inspect.open' : 'task.occurrence.openPlan', { title: template.name })
          "
          :data-keyboard-item="String(occurrence.id)"
          data-testid="task-occurrence-body"
          @click="
            inspect
              ? emit('inspect', String(occurrence.id))
              : emit('open-plan', String(template.id))
          "
        >
          <div class="flex min-w-0 items-center gap-2">
            <h3 class="min-w-0 truncate text-sm font-medium text-foreground">
              <span
                class="task-strike-text truncate"
                :class="{
                  'task-strike-text--done': occurrence.status === 'Completed',
                  'task-strike-text--animate':
                    occurrence.status === 'Completed' && Boolean(completionPhase),
                  'task-strike-text--restore': completionPhase === 'restoring',
                }"
              >
                {{ template.name }}
              </span>
            </h3>
            <Badge
              v-if="
                isOverdue || (occurrence.status !== 'Pending' && occurrence.status !== 'Completed')
              "
              :variant="isOverdue ? 'destructive' : statusVariant"
              class="h-5 shrink-0 px-1.5 py-0 text-[10px] font-normal"
            >
              {{ statusLabel }}
            </Badge>
            <TooltipProvider v-if="template.goalBinding" :delay-duration="200">
              <Tooltip>
                <TooltipTrigger as-child>
                  <span
                    class="hidden shrink-0 items-center text-primary/75 @xl/panel:inline-flex"
                    :aria-label="goalName || t('task.occurrence.goalLinked')"
                  >
                    <Target class="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top">{{
                  goalName || t('task.occurrence.goalLinked')
                }}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
          <div class="mt-1 flex min-w-0 items-center gap-2 text-[11px] text-muted-foreground">
            <span class="shrink-0">{{ scheduleLabel }}</span>
            <template v-if="position">
              <span aria-hidden="true">·</span>
              <span class="shrink-0">
                {{
                  t('task.occurrence.repeatPosition', {
                    position: position.position,
                    total: position.total,
                  })
                }}
              </span>
            </template>
            <template v-else-if="template.schedule.kind === 'Recurring'">
              <span aria-hidden="true">·</span>
              <span class="shrink-0">{{ t('task.occurrence.recurring') }}</span>
            </template>
            <template v-if="template.labels.length">
              <span aria-hidden="true">·</span>
              <span class="min-w-0 truncate">
                {{ template.labels.map((label) => `#${label.name}`).join(' ') }}
              </span>
            </template>
          </div>
        </button>

        <div
          class="flex shrink-0 items-center gap-0.5 opacity-70 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
          data-testid="task-occurrence-actions"
        >
          <TooltipProvider :delay-duration="300">
            <Tooltip v-if="occurrence.status === 'Pending' || occurrence.status === 'InProgress'">
              <TooltipTrigger as-child>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  class="h-8 w-8 text-muted-foreground"
                  :disabled="busy"
                  :aria-label="t('task.occurrence.markMissed')"
                  data-testid="task-occurrence-missed"
                  @click.stop="emit('missed', String(occurrence.id))"
                >
                  <ClockAlert class="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{{
                t('task.occurrence.tooltip.markMissed')
              }}</TooltipContent>
            </Tooltip>
            <Tooltip v-if="occurrence.status === 'Pending' || occurrence.status === 'InProgress'">
              <TooltipTrigger as-child>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  class="h-8 w-8 text-muted-foreground"
                  :disabled="busy"
                  :aria-label="t('task.action.skip')"
                  data-testid="task-occurrence-skip"
                  @click.stop="emit('skip', String(occurrence.id))"
                >
                  <SkipForward class="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{{ t('task.occurrence.tooltip.skip') }}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>

      <div
        v-if="occurrence.checklistState.length"
        class="border-t border-border/50 py-2 pl-12 pr-3"
        data-testid="task-occurrence-checklist"
      >
        <div class="grid gap-x-6 gap-y-1 @2xl/panel:grid-cols-2">
          <label
            v-for="item in occurrence.checklistState"
            :key="item.definitionId"
            class="flex min-w-0 items-center gap-2 py-1 text-sm"
            @click.stop
          >
            <Checkbox
              :model-value="item.completed"
              :disabled="busy"
              :aria-label="item.titleSnapshot"
              :data-testid="`task-occurrence-checklist-${item.definitionId}`"
              @update:model-value="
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
              class="task-strike-text min-w-0 truncate"
              :class="{ 'task-strike-text--done task-strike-text--animate': item.completed }"
            >
              {{ item.titleSnapshot }}
            </span>
          </label>
        </div>
      </div>
    </div>
  </article>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  Badge,
  Button,
  Checkbox,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@memoflow/ui-vue-shadcn';
import { Circle, CircleCheck, ClockAlert, SkipForward, Target } from '@lucide/vue';
import type { TaskOccurrenceClientDTO, TaskPlanClientDTO } from '@memoflow/task-contracts';
import type { TaskCompletionAnimationPhase } from '../composables/useTaskCompletionTransition';
import '../styles/task-completion-motion.css';
import {
  getTaskOccurrenceScheduleLabel,
  getTaskOccurrenceStatusLabel,
  isTaskOccurrenceOverdue,
} from '../utils/task-occurrence-presentation';
import { useTaskUiHost } from '../task-ui-host';

const taskHost = useTaskUiHost();

const props = withDefaults(
  defineProps<{
    occurrence: TaskOccurrenceClientDTO;
    template: TaskPlanClientDTO;
    goalName?: string;
    position?: { position: number; total: number } | null;
    busy?: boolean;
    inspect?: boolean;
    now?: number;
    completionPhase?: TaskCompletionAnimationPhase | null;
  }>(),
  {
    goalName: undefined,
    position: null,
    busy: false,
    inspect: false,
    now: undefined,
    completionPhase: null,
  },
);

const emit = defineEmits<{
  inspect: [occurrenceId: string];
  'open-plan': [planId: string];
  complete: [occurrenceId: string];
  uncomplete: [occurrenceId: string];
  missed: [occurrenceId: string];
  skip: [occurrenceId: string];
  'checklist-change': [
    occurrenceId: string,
    definitionId: string,
    completed: boolean,
    expectedVersion: number,
  ];
}>();

const { t } = useI18n();
const effectiveNow = computed(() => props.now ?? Date.now());
const isOverdue = computed(() => isTaskOccurrenceOverdue(props.occurrence, effectiveNow.value));
const statusLabel = computed(() =>
  getTaskOccurrenceStatusLabel(t, props.occurrence, effectiveNow.value),
);
const scheduleLabel = computed(() => getTaskOccurrenceScheduleLabel(t, props.occurrence, taskHost));
const statusVariant = computed(() => {
  if (props.occurrence.status === 'Completed') return 'default';
  if (props.occurrence.status === 'Missed') return 'destructive';
  return 'secondary';
});
</script>

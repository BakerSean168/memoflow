<template>
  <section class="space-y-3" data-testid="goal-workspace-key-results">
    <div class="flex items-center justify-between gap-3">
      <div class="flex items-baseline gap-2">
        <h2 class="font-semibold">{{ t('goal.detail.keyResults') }}</h2>
        <span class="text-xs text-muted-foreground">{{ keyResults.length }}</span>
      </div>
      <div class="flex items-center gap-2">
        <span class="text-xs text-muted-foreground" data-testid="goal-overall-progress">
          {{ keyResults.length ? `${Math.round(goal.overallProgress)}%` : '—' }}
        </span>
        <Button
          variant="ghost"
          size="sm"
          class="h-8 gap-1.5 text-muted-foreground"
          data-testid="goal-add-key-result"
          :disabled="disabled"
          @click="emit('open-create-kr')"
        >
          <Plus class="h-4 w-4" />
          {{ t('goal.detail.addKR') }}
        </Button>
      </div>
    </div>
    <Progress v-if="keyResults.length" class="h-1" :model-value="goal.overallProgress" />
    <p v-else class="text-xs text-muted-foreground" data-testid="goal-progress-needs-kr">
      {{ t('goal.detail.progressNeedsKr') }}
    </p>

    <div v-if="keyResults.length" class="divide-y border-y border-[hsl(var(--border-subtle))]">
      <article
        v-for="kr in keyResults"
        :key="kr.id"
        class="px-4 py-3"
        :data-testid="`goal-kr-summary-${kr.id}`"
      >
        <div class="flex items-center justify-between gap-3">
          <div class="flex min-w-0 flex-1 items-center gap-2">
            <GoalKeyResultDirectControls
              class="min-w-0 max-w-full"
              :key-result="kr"
              :goal-target="goal.target"
              :disabled="disabled"
              section="header"
              :on-save="(patch) => updateKrFields(kr.id, patch)"
            />
            <CheckCircle2
              v-if="kr.isCompleted"
              class="h-4 w-4 shrink-0 text-success"
              aria-hidden="true"
            />
            <span
              v-if="completionDelta(kr)"
              class="shrink-0 rounded-full bg-success/12 px-2 py-0.5 text-[11px] font-medium text-success"
            >
              {{ completionDelta(kr) }}
            </span>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <span
              class="font-mono text-sm font-medium tabular-nums"
              :class="kr.isCompleted ? 'text-success' : 'text-foreground'"
            >
              {{ kr.progress.currentValue }} / {{ kr.progress.targetValue
              }}{{ kr.progress.unit ? ` ${kr.progress.unit}` : '' }}
            </span>
            <button
              type="button"
              class="flex h-6 w-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-[hsl(var(--hover))] hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              :aria-expanded="isKrExpanded(kr)"
              @click="emit('toggle-kr-expanded', kr)"
            >
              <ChevronRight
                class="h-3.5 w-3.5 transition-transform duration-150"
                :class="{ 'rotate-90': isKrExpanded(kr) }"
                aria-hidden="true"
              />
            </button>
          </div>
        </div>

        <div
          v-if="isKrExpanded(kr)"
          class="mt-3 grid gap-3 @md/panel:grid-cols-[minmax(0,1fr)_9rem] @lg/panel:grid-cols-[minmax(0,1fr)_9.75rem] @md/panel:items-stretch"
        >
          <GoalKeyResultTrajectoryPlot
            readonly
            class="mt-0! h-full min-h-36"
            :completed="kr.isCompleted"
            :completion-note="completionDelta(kr)"
            :initial-value="kr.progress.initialValue"
            :current-value="kr.progress.currentValue"
            :target-value="kr.progress.targetValue"
            :unit="kr.progress.unit ?? ''"
            :start-label="startLabel"
            :current-label="kr.isCompleted ? formatShortDateMsValue(kr.updatedAt) : todayShortYmd"
            :target-label="formatShortTargetValue(kr.target ?? goal.target)"
            :check-in-test-id="`goal-quick-check-in-${kr.id}`"
            :check-in-label="`${t('goal.recordDialog.addTitle')}: ${kr.title}`"
            @check-in="emit('open-quick-check-in', kr.id)"
          >
            <template #target-label>
              <dl data-testid="kr-timeframe">
                <div>
                  <dt class="sr-only">{{ t('goal.dialog.krTargetTimeframe') }}</dt>
                  <dd>
                    <GoalTimeframePicker
                      :model-value="kr.target ?? null"
                      :test-id="`goal-kr-timeframe-${kr.id}`"
                      :aria-label="t('goal.dialog.krTargetTimeframe')"
                      :placeholder="formatShortTargetValue(kr.target ?? goal.target)"
                      :disabled="disabled"
                      @update:model-value="updateKrFields(kr.id, { target: $event })"
                    />
                  </dd>
                </div>
              </dl>
            </template>
          </GoalKeyResultTrajectoryPlot>

          <div class="flex min-w-0 flex-col justify-between gap-3 pt-1">
            <div class="space-y-2.5">
              <GoalKeyResultDirectControls
                :key-result="kr"
                :goal-target="goal.target"
                :disabled="disabled"
                hide-timeframe
                section="body"
                vertical
                :on-save="(patch) => updateKrFields(kr.id, patch)"
              />
              <div
                v-if="linkedTaskCount(kr.id) > 0"
                class="flex items-center justify-between gap-2 text-xs text-muted-foreground"
              >
                <span>{{ t('goal.list.tasks') }}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  class="h-7 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                  @click="emit('open-task-scope', String(kr.id))"
                >
                  {{ t('goal.list.linkedTasks', { count: linkedTaskCount(kr.id) }) }} →
                </Button>
              </div>
            </div>

            <div class="flex items-center justify-end gap-1.5">
              <TooltipProvider :delay-duration="250">
                <Tooltip>
                  <TooltipTrigger as-child>
                    <Button
                      variant="ghost"
                      size="icon"
                      class="h-8 w-8 text-muted-foreground hover:text-foreground"
                      :aria-label="t('goal.detail.createBoundTask')"
                      :data-testid="`goal-kr-create-task-${kr.id}`"
                      :disabled="disabled"
                      @click="emit('create-task-for-goal', String(kr.id))"
                    >
                      <Plus class="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{{ t('goal.detail.createBoundTask') }}</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger as-child>
                    <Button
                      variant="ghost"
                      size="icon"
                      class="h-8 w-8 text-info hover:bg-info/12 hover:text-info/80"
                      :aria-label="t('goal.route.krDetail')"
                      :data-testid="`goal-kr-detail-${kr.id}`"
                      @click="emit('open-kr', kr.id)"
                    >
                      <Eye class="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{{ t('goal.route.krDetail') }}</TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger as-child>
                    <Button
                      variant="ghost"
                      size="icon"
                      class="h-8 w-8 text-destructive hover:bg-destructive/12 hover:text-destructive"
                      :aria-label="t('common.delete')"
                      :disabled="disabled"
                      @click="emit('remove-kr', String(kr.id))"
                    >
                      <Trash2 class="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{{ t('common.delete') }}</TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
          </div>
        </div>
      </article>
    </div>
    <AppEmptyState
      v-else
      :icon="Target"
      :title="t('goal.detail.noKrTitle')"
      :description="t('goal.detail.noKrDescription')"
      :action-label="t('goal.detail.addKR')"
      density="inline"
      @action="emit('open-create-kr')"
    />
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { CheckCircle2, ChevronRight, Eye, Plus, Target, Trash2 } from '@lucide/vue';
import {
  Button,
  Progress,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@memoflow/ui-vue-shadcn';
import type {
  GoalClientDTO,
  GoalTimeframe,
  KeyResultClientDTO,
  UpdateKeyResultReq,
} from '@memoflow/goal-contracts';
import { useGoalUiHost } from '../goal-ui-host';
import GoalKeyResultDirectControls from './GoalKeyResultDirectControls.vue';
import GoalKeyResultTrajectoryPlot from './GoalKeyResultTrajectoryPlot.vue';
import GoalTimeframePicker from './GoalTimeframePicker.vue';
import {
  formatShortDateMs,
  formatShortTarget,
  formatShortYmd,
  krCompletionDelta,
} from '../views/goal-detail-pure';

const goalHost = useGoalUiHost();
const { AppEmptyState } = goalHost.components;
const { getProductTodayYmd } = goalHost;

type KeyResultPatch = Pick<
  UpdateKeyResultReq,
  'title' | 'description' | 'calculationMethod' | 'weight' | 'target'
>;

const props = defineProps<{
  goal: GoalClientDTO;
  keyResults: KeyResultClientDTO[];
  disabled: boolean;
  isKrExpanded: (kr: KeyResultClientDTO) => boolean;
  linkedTaskCount: (keyResultId: string) => number;
  updateKrFields: (keyResultId: string, patch: KeyResultPatch) => Promise<boolean>;
}>();

const emit = defineEmits<{
  'open-create-kr': [];
  'open-quick-check-in': [string];
  'toggle-kr-expanded': [KeyResultClientDTO];
  'open-task-scope': [string];
  'create-task-for-goal': [string];
  'open-kr': [string];
  'remove-kr': [string];
}>();

const { t, locale } = useI18n();

const todayShortYmd = computed(() => formatShortYmd(getProductTodayYmd(), locale.value));
const startLabel = computed(() =>
  props.goal.start
    ? formatShortTarget(props.goal.start, locale.value, t)
    : t('goal.dialog.krTrajectoryNotSet'),
);

function completionDelta(kr: KeyResultClientDTO): string | null {
  return krCompletionDelta(kr, props.goal.target, locale.value);
}

function formatShortTargetValue(target: GoalTimeframe | null | undefined): string {
  return formatShortTarget(target, locale.value, t);
}
function formatShortDateMsValue(ms: number): string {
  return formatShortDateMs(ms, locale.value);
}
</script>

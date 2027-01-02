<template>
  <div
    class="flex min-w-0 flex-wrap items-center gap-2"
    data-testid="task-plan-workspace-properties"
  >
    <DropdownMenu>
      <DropdownMenuTrigger as-child>
        <ProductPropertyChip :disabled="state.isSaving || !!state.viewModel.isArchived">
          <template #icon>
            <CircleDot class="h-3.5 w-3.5" />
          </template>
          {{ state.viewModel.stateText ?? state.viewModel.statusText }}
        </ProductPropertyChip>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" class="w-44">
        <DropdownMenuItem v-if="state.viewModel.isActive" @click="emit('pause')">
          <Pause class="mr-2 h-4 w-4 text-muted-foreground" />
          {{ t('task.action.pause') }}
        </DropdownMenuItem>
        <DropdownMenuItem
          v-else-if="state.viewModel.isPaused && !state.viewModel.isArchived"
          @click="emit('activate')"
        >
          <Play class="mr-2 h-4 w-4 text-muted-foreground" />
          {{ t('task.action.activate') }}
        </DropdownMenuItem>
        <DropdownMenuItem
          v-if="
            !state.viewModel.isArchived && (state.viewModel.isActive || state.viewModel.isPaused)
          "
          @click="emit('abandon')"
        >
          <CircleStop class="mr-2 h-4 w-4 text-muted-foreground" />
          {{ t('task.action.abandon') }}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>

    <Popover
      :open="state.activeProperty === 'schedule'"
      @update:open="emit('set-property-open', 'schedule', $event)"
    >
      <PopoverTrigger as-child>
        <ProductPropertyChip
          data-testid="task-detail-schedule-chip"
          :active="state.activeProperty === 'schedule'"
          :disabled="state.isSaving || !!state.viewModel.isArchived"
        >
          <template #icon><CalendarClock class="h-3.5 w-3.5" /></template>
          {{ state.scheduleChipLabel }}
        </ProductPropertyChip>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        class="max-h-[70vh] w-[440px] max-w-[calc(100vw-2rem)] overflow-y-auto scrollbar-gutter-stable rounded-xl p-3"
      >
        <TimeConfigSection
          :model-value="state.viewModel"
          is-edit-mode
          @update:model-value="emit('save-inline-plan', $event)"
        />
      </PopoverContent>
    </Popover>

    <Popover
      :open="state.activeProperty === 'recurrence'"
      @update:open="emit('set-property-open', 'recurrence', $event)"
    >
      <PopoverTrigger as-child>
        <ProductPropertyChip
          data-testid="task-detail-recurrence-chip"
          :active="state.activeProperty === 'recurrence'"
          :disabled="state.isSaving || !!state.viewModel.isArchived"
        >
          <template #icon><Repeat2 class="h-3.5 w-3.5" /></template>
          {{ state.viewModel.recurrenceText }}
        </ProductPropertyChip>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        class="max-h-[70vh] w-[460px] max-w-[calc(100vw-2rem)] overflow-y-auto scrollbar-gutter-stable rounded-xl p-3"
      >
        <RecurrenceSection
          :model-value="state.viewModel"
          @update:model-value="emit('save-inline-plan', $event)"
        />
      </PopoverContent>
    </Popover>

    <Popover
      :open="state.activeProperty === 'importance'"
      @update:open="emit('set-property-open', 'importance', $event)"
    >
      <PopoverTrigger as-child>
        <ProductPropertyChip
          data-testid="task-detail-importance-chip"
          :active="state.activeProperty === 'importance'"
          :disabled="state.isSaving || !!state.viewModel.isArchived"
        >
          <template #icon><Flag class="h-3.5 w-3.5" /></template>
          {{ state.viewModel.importanceText }}
        </ProductPropertyChip>
      </PopoverTrigger>
      <PopoverContent align="start" class="w-60 p-1.5">
        <Button
          v-for="option in importanceOptions"
          :key="option.value"
          type="button"
          variant="ghost"
          class="h-9 w-full justify-start gap-2 rounded-md px-2 font-normal"
          :class="
            state.viewModel.importance === option.value ? 'bg-accent text-accent-foreground' : ''
          "
          @click="emit('save-importance', option.value)"
        >
          <component :is="option.icon" class="h-4 w-4 shrink-0 text-muted-foreground" />
          <span class="min-w-0 flex-1 text-left">{{ option.title }}</span>
          <Check
            class="h-4 w-4 shrink-0"
            :class="state.viewModel.importance === option.value ? 'opacity-100' : 'opacity-0'"
          />
        </Button>
      </PopoverContent>
    </Popover>

    <ProductMoreProperties
      v-if="state.hasMorePropertiesMenuItems"
      :label="t('task.detail.moreProperties')"
      test-id="task-properties-more"
    >
      <DropdownMenuSub v-if="!state.viewModel.goalBinding && !state.showGoalEditor">
        <DropdownMenuSubTrigger>
          <Target class="mr-2 h-4 w-4 text-muted-foreground" />
          {{ t('task.detail.linkedGoal') }}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent class="w-72">
          <DropdownMenuItem
            v-for="option in state.goalOptions"
            :key="option.id"
            @click="emit('quick-bind-goal', option.id)"
          >
            <Flag class="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
            <div class="min-w-0 flex-1">
              <div class="truncate">{{ option.title }}</div>
              <div v-if="option.description" class="truncate text-xs text-muted-foreground">
                {{ option.description }}
              </div>
            </div>
          </DropdownMenuItem>
          <DropdownMenuItem v-if="state.loadingGoals" disabled>
            {{ t('task.krLinks.loadingGoals') }}
          </DropdownMenuItem>
          <DropdownMenuItem v-else-if="state.goalOptions.length === 0" disabled>
            {{ t('task.krLinks.noGoals') }}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem @click="emit('open-goal-editor')">
            <Pencil class="mr-2 h-4 w-4 text-muted-foreground" />
            {{ t('task.detail.advancedGoalBinding') }}
          </DropdownMenuItem>
        </DropdownMenuSubContent>
      </DropdownMenuSub>

      <DropdownMenuSub v-if="state.labelIds.length === 0 && !state.showLabelsEditor">
        <DropdownMenuSubTrigger>
          <Tag class="mr-2 h-4 w-4 text-muted-foreground" />
          {{ t('task.metadata.labels') }}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent class="w-60">
          <DropdownMenuCheckboxItem
            v-for="option in state.labelOptions"
            :key="option.id"
            :model-value="state.labelIds.includes(option.id)"
            @update:model-value="emit('toggle-label', option.id)"
            @select.prevent
          >
            <span
              v-if="option.color"
              class="mr-2 h-2.5 w-2.5 shrink-0 rounded-full border border-[hsl(var(--border-subtle))]"
              :style="{ backgroundColor: option.color }"
            />
            <span class="min-w-0 flex-1 truncate">{{ option.name }}</span>
          </DropdownMenuCheckboxItem>
          <DropdownMenuItem v-if="state.labelOptions.length === 0" disabled>
            {{ t('task.metadata.noLabels') }}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem @click="emit('open-labels-editor')">
            <Plus class="mr-2 h-4 w-4 text-muted-foreground" />
            {{ t('task.detail.createOrManageLabels') }}
          </DropdownMenuItem>
        </DropdownMenuSubContent>
      </DropdownMenuSub>

      <DropdownMenuSub v-if="state.reminderTriggers.length === 0 && !state.showReminderEditor">
        <DropdownMenuSubTrigger>
          <Bell class="mr-2 h-4 w-4 text-muted-foreground" />
          {{ t('task.detail.reminders') }}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent class="w-96 max-w-[calc(100vw-2rem)]">
          <TaskReminderMenuItems
            :model-value="state.taskReminderConfig"
            :disabled="state.isSaving || !!state.viewModel.isArchived"
            @update:model-value="emit('save-reminder-config', $event)"
            @request-custom-time="emit('open-custom-reminder')"
            @request-advanced="emit('open-reminder-editor')"
          />
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    </ProductMoreProperties>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  ArrowDown,
  ArrowUp,
  Bell,
  CalendarClock,
  Check,
  ChevronsDown,
  ChevronsUp,
  CircleDot,
  CircleStop,
  Flag,
  Minus,
  Pause,
  Pencil,
  Play,
  Plus,
  Repeat2,
  Tag,
  Target,
} from '@lucide/vue';
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@memoflow/ui-vue-shadcn';
import { ImportanceLevel } from '@memoflow/shared-primitives';
import type { TaskReminderConfigDTO } from '@memoflow/task-contracts';
import TaskReminderMenuItems from '../TaskReminderMenuItems.vue';
import RecurrenceSection from '../TaskPlanForm/sections/RecurrenceSection.vue';
import TimeConfigSection from '../TaskPlanForm/sections/TimeConfigSection.vue';
import type { TaskDetailPropertyEditor } from '../../composables/useTaskDetailEditors';
import type { TaskDetailPropertyChipsState } from './types';
import { useTaskUiHost } from '../../task-ui-host';

const taskHost = useTaskUiHost();

const ProductPropertyChip = taskHost.components['ProductPropertyChip'];
const ProductMoreProperties = taskHost.components['ProductMoreProperties'];

defineProps<{ state: TaskDetailPropertyChipsState }>();

const emit = defineEmits<{
  pause: [];
  activate: [];
  abandon: [];
  'set-property-open': [property: TaskDetailPropertyEditor, open: boolean];
  'save-inline-plan': [vm: import('../types').TaskPlanViewModel];
  'save-importance': [value: ImportanceLevel];
  'quick-bind-goal': [goalId: string];
  'open-goal-editor': [];
  'toggle-label': [labelId: string];
  'open-labels-editor': [];
  'save-reminder-config': [value: TaskReminderConfigDTO | null];
  'open-custom-reminder': [];
  'open-reminder-editor': [];
}>();

const { t } = useI18n();

const importanceOptions = computed(() => [
  { title: t('task.metadata.importanceCritical'), value: ImportanceLevel.Vital, icon: ChevronsUp },
  { title: t('task.metadata.importanceHigh'), value: ImportanceLevel.Important, icon: ArrowUp },
  { title: t('task.metadata.importanceMedium'), value: ImportanceLevel.Moderate, icon: Minus },
  { title: t('task.metadata.importanceLow'), value: ImportanceLevel.Minor, icon: ArrowDown },
  {
    title: t('task.metadata.importanceMinimal'),
    value: ImportanceLevel.Trivial,
    icon: ChevronsDown,
  },
]);
</script>

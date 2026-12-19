<template>
  <article
    class="space-y-4 border-b border-[hsl(var(--border-subtle))] pb-5"
    data-testid="goal-workspace-header"
  >
    <ProductEntityIdentity data-testid="goal-detail-identity">
      <ProductAutoTextarea
        v-model="nameDraftModel"
        :max-length="80"
        :rows="1"
        data-testid="goal-detail-title"
        class="-mx-1 min-h-9 rounded-md px-1 text-2xl font-semibold leading-tight tracking-tight transition-colors hover:bg-[hsl(var(--hover)/0.62)] focus-visible:bg-[hsl(var(--selected)/0.72)]"
        :placeholder="t('goal.dialog.goalTitlePlaceholder')"
        :disabled="disabled"
        @blur="emit('save-name')"
        @keydown.enter.exact.prevent="blurKeyboardTarget"
        @keydown.esc.prevent="emit('reset-drafts')"
      />
      <ProductAutoTextarea
        v-model="summaryDraftModel"
        :max-length="255"
        :rows="1"
        data-testid="goal-detail-summary"
        class="-mx-1 min-h-7 rounded-md px-1 text-sm leading-5 text-muted-foreground transition-colors hover:bg-[hsl(var(--hover)/0.62)] focus-visible:bg-[hsl(var(--selected)/0.72)]"
        :placeholder="t('goal.dialog.summaryPlaceholder')"
        :disabled="disabled"
        @blur="emit('save-summary')"
        @keydown.enter.exact.prevent="blurKeyboardTarget"
        @keydown.esc.prevent="emit('reset-drafts')"
      />
    </ProductEntityIdentity>

    <div class="space-y-0.5" data-testid="goal-detail-metadata">
      <ProductMetadataRow :label="t('goal.detail.properties')" data-testid="goal-properties-row">
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <div data-testid="goal-status" :data-goal-status="goal.status">
            <GoalStatusPicker
              :model-value="goal.status"
              :base-status="goal.status"
              :disabled="disabled"
              @update:model-value="emit('change-status', $event)"
            />
          </div>

          <GoalTimeframePicker
            v-if="startDraft || showStartEditor"
            :model-value="startDraft"
            :label="t('goal.dialog.startDate')"
            test-id="goal-detail-start"
            :aria-label="t('goal.dialog.startDate')"
            :placeholder="t('goal.dialog.startDate')"
            :max-start-boundary="targetDraft ? goalTimeframeEndBoundary(targetDraft) : undefined"
            :constraint-text="t('goal.dialog.startAfterTarget')"
            :disabled="disabled"
            @update:model-value="emit('save-start', $event)"
          />

          <GoalTimeframePicker
            v-if="targetDraft || showTargetEditor"
            :model-value="targetDraft"
            test-id="goal-detail-target"
            :aria-label="t('goal.detail.target')"
            :placeholder="t('goal.detail.target')"
            :min-end-boundary="startDraft ? goalTimeframeStartBoundary(startDraft) : undefined"
            :constraint-text="t('goal.dialog.targetBeforeStart')"
            :disabled="disabled"
            @update:model-value="emit('save-target', $event)"
          />

          <Badge v-if="pastTarget" variant="secondary" data-testid="goal-past-target">
            {{ t('goal.list.pastTarget') }}
          </Badge>

          <ProductMoreProperties
            v-if="hasMorePropertiesMenuItems"
            :label="t('goal.detail.moreProperties')"
            test-id="goal-properties-more"
          >
            <DropdownMenuItem
              v-if="!startDraft && !showStartEditor"
              @click="emit('show-start-editor')"
            >
              <CalendarRange class="mr-2 h-4 w-4 text-muted-foreground" />
              {{ t('goal.dialog.startDate') }}
            </DropdownMenuItem>
            <DropdownMenuItem
              v-if="!targetDraft && !showTargetEditor"
              @click="emit('show-target-editor')"
            >
              <CalendarRange class="mr-2 h-4 w-4 text-muted-foreground" />
              {{ t('goal.detail.target') }}
            </DropdownMenuItem>
            <DropdownMenuSub v-if="pendingReminderTriggers.length === 0">
              <DropdownMenuSubTrigger>
                <BellRing class="mr-2 h-4 w-4 text-muted-foreground" />
                {{ t('goal.reminder.reminder') }}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent class="w-96 max-w-[calc(100vw-2rem)]">
                <GoalReminderMenuItems
                  :model-value="reminderConfigDraft"
                  :start="startDraft"
                  :target="targetDraft"
                  :disabled="disabled"
                  @update:model-value="emit('save-reminder-config', $event)"
                  @request-custom-time="emit('open-custom-reminder-picker')"
                />
              </DropdownMenuSubContent>
            </DropdownMenuSub>

            <DropdownMenuSub v-if="labelIdsDraft.length === 0 && !showLabelsEditor">
              <DropdownMenuSubTrigger>
                <Tag class="mr-2 h-4 w-4 text-muted-foreground" />
                {{ t('goal.dialog.labels') }}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent class="w-60">
                <DropdownMenuCheckboxItem
                  v-for="option in labelOptions"
                  :key="option.id"
                  :model-value="labelIdsDraft.includes(option.id)"
                  @update:model-value="emit('toggle-label-selection', option.id)"
                  @select.prevent
                >
                  <span
                    v-if="option.color"
                    class="mr-2 h-2.5 w-2.5 shrink-0 rounded-full border border-[hsl(var(--border-subtle))]"
                    :style="{ backgroundColor: option.color }"
                  />
                  <span class="min-w-0 flex-1 truncate">{{ option.name }}</span>
                </DropdownMenuCheckboxItem>
                <DropdownMenuItem v-if="labelOptions.length === 0" disabled>
                  {{ t('goal.list.noLabels') }}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem @click="emit('open-labels-editor')">
                  <Plus class="mr-2 h-4 w-4 text-muted-foreground" />
                  {{ t('goal.detail.createOrManageLabels') }}
                </DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>

            <DropdownMenuSub v-if="taskCount === 0">
              <DropdownMenuSubTrigger>
                <ListTodo class="mr-2 h-4 w-4 text-muted-foreground" />
                {{ t('goal.list.tasks') }}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent class="w-52">
                <DropdownMenuItem @click="emit('create-task-for-goal')">
                  <Plus class="mr-2 h-4 w-4 text-muted-foreground" />
                  {{ t('goal.detail.createBoundTask') }}
                </DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>

            <DropdownMenuSub v-if="knowledgeCount === 0">
              <DropdownMenuSubTrigger>
                <NotebookText class="mr-2 h-4 w-4 text-muted-foreground" />
                {{ t('goal.list.knowledge') }}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent class="w-72">
                <GoalKnowledgeMenuItems
                  :goal-id="goalId"
                  :linked-document-ids="linkedKnowledgeDocumentIds"
                  :disabled="disabled"
                  @changed="emit('knowledge-changed')"
                />
              </DropdownMenuSubContent>
            </DropdownMenuSub>

            <DropdownMenuSub v-if="reviewCount === 0">
              <DropdownMenuSubTrigger>
                <History class="mr-2 h-4 w-4 text-muted-foreground" />
                {{ t('goal.list.reviews') }}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent class="w-48">
                <DropdownMenuItem @click="emit('open-review-create')">
                  <Plus class="mr-2 h-4 w-4 text-muted-foreground" />
                  {{ t('goal.detail.createReview') }}
                </DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </ProductMoreProperties>
        </div>
      </ProductMetadataRow>

      <ProductMetadataRow
        v-if="pendingReminderTriggers.length"
        :label="t('goal.reminder.reminder')"
        data-testid="goal-reminders-row"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-1.5">
          <DropdownMenu
            v-for="trigger in pendingReminderTriggers"
            :key="reminderTriggerKey(trigger)"
          >
            <DropdownMenuTrigger as-child>
              <button type="button" class="max-w-64">
                <Badge
                  variant="outline"
                  class="h-7 max-w-full rounded-full border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised)/0.46)] px-2 font-normal hover:bg-[hsl(var(--hover))]"
                >
                  <span class="truncate">{{ reminderTriggerLabelText(trigger) }}</span>
                </Badge>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" class="w-44">
              <DropdownMenuItem
                class="text-destructive focus:text-destructive"
                @click="emit('remove-reminder-trigger', trigger)"
              >
                <Trash2 class="mr-2 h-4 w-4" />
                {{ t('goal.reminder.removeReminder') }}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <DropdownMenu>
            <DropdownMenuTrigger as-child>
              <Button
                variant="ghost"
                size="icon"
                class="h-7 w-7 rounded-full text-muted-foreground"
                :aria-label="t('goal.reminder.addReminder')"
                :disabled="disabled"
              >
                <Plus class="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" class="w-96 max-w-[calc(100vw-2rem)]">
              <GoalReminderMenuItems
                :model-value="reminderConfigDraft"
                :start="startDraft"
                :target="targetDraft"
                :disabled="disabled"
                @update:model-value="emit('save-reminder-config', $event)"
                @request-custom-time="emit('open-custom-reminder-picker')"
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </ProductMetadataRow>

      <ProductMetadataRow
        v-if="labelIdsDraft.length || showLabelsEditor"
        :label="t('goal.dialog.labels')"
        data-testid="goal-labels-row"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-1.5">
          <Badge
            v-for="option in selectedLabelOptions"
            :key="option.id"
            variant="outline"
            class="h-7 max-w-48 gap-1.5 rounded-full border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised)/0.46)] px-2 font-normal"
          >
            <span
              v-if="option.color"
              class="h-2 w-2 shrink-0 rounded-full border border-[hsl(var(--border-subtle))]"
              :style="{ backgroundColor: option.color }"
            />
            <span class="truncate">{{ option.name }}</span>
          </Badge>

          <Popover v-model:open="labelsPopoverOpenModel">
            <PopoverTrigger as-child>
              <Button
                variant="ghost"
                size="icon"
                class="h-7 w-7 rounded-full text-muted-foreground"
                :aria-label="t('goal.detail.createOrManageLabels')"
              >
                <Plus class="h-3.5 w-3.5" />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" class="w-80 max-w-[calc(100vw-2rem)] p-0">
              <LabelCommandPanel
                :model-value="labelIdsDraft"
                :options="labelOptions"
                :disabled="labelsLoading || disabled"
                allow-create
                :search-placeholder="t('goal.list.searchLabels')"
                :empty-text="t('goal.list.noLabels')"
                :create-label="t('goal.dialog.createLabel')"
                @update:model-value="emit('save-label-ids', $event)"
                @create="emit('create-and-select-label', $event)"
              />
            </PopoverContent>
          </Popover>
        </div>
      </ProductMetadataRow>

      <ProductMetadataRow
        v-if="taskCount > 0"
        :label="t('goal.list.tasks')"
        data-testid="goal-tasks-row"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-1.5">
          <button
            v-for="task in taskPreviewItems"
            :key="task.taskPlanId"
            type="button"
            class="max-w-56"
            @click="emit('open-task', task.taskPlanId)"
          >
            <Badge
              variant="outline"
              class="h-7 max-w-full rounded-full border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised)/0.46)] px-2 font-normal hover:bg-[hsl(var(--hover))]"
            >
              <span class="truncate">{{ task.name }}</span>
            </Badge>
          </button>
          <LinkedCollectionExpander
            :key="goalId"
            :title="t('goal.list.tasks')"
            :total="taskCount"
            :load="loadLinkedTasks"
            :item-key="(task) => task.taskPlanId"
            data-testid="goal-linked-tasks"
          >
            <template #row="{ item: task, close }">
              <Button
                type="button"
                variant="ghost"
                class="h-auto min-h-8 w-full justify-between gap-2 px-2 py-1 text-left"
                @click="
                  close();
                  emit('open-task', task.taskPlanId);
                "
              >
                <span class="flex min-w-0 flex-1 items-center gap-1.5">
                  <span class="min-w-0 truncate" :title="task.name">{{ task.name }}</span>
                  <Badge
                    v-if="task.outcome === 'Succeeded'"
                    variant="outline"
                    class="shrink-0 border-success/30 bg-success/12 px-1.5 py-0 text-[11px] font-medium text-success"
                  >
                    {{ taskStateLabel(task) }}
                  </Badge>
                </span>
                <time
                  v-if="task.dueAt != null"
                  class="shrink-0 text-xs text-muted-foreground tabular-nums"
                  :datetime="new Date(task.dueAt).toISOString()"
                  >{{ formatProductDateTime(task.dueAt) }}</time
                >
              </Button>
            </template>
          </LinkedCollectionExpander>
          <Button
            variant="ghost"
            size="icon"
            class="h-7 w-7 rounded-full text-muted-foreground"
            :aria-label="t('goal.detail.addOrCreateTask')"
            @click="emit('create-task-for-goal')"
          >
            <Plus class="h-3.5 w-3.5" />
          </Button>
        </div>
      </ProductMetadataRow>

      <ProductMetadataRow
        v-if="knowledgeCount > 0"
        :label="t('goal.list.knowledge')"
        data-testid="goal-knowledge-row"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-1.5">
          <template v-for="note in knowledgePreviewItems" :key="note.relationId">
            <button
              v-if="note.state === 'Resolved'"
              type="button"
              class="max-w-56 disabled:cursor-default disabled:opacity-60"
              :disabled="!openLocalVaultNote"
              data-testid="goal-knowledge-note"
              @click="emit('open-knowledge', note.relativePath)"
            >
              <Badge
                variant="outline"
                class="h-7 max-w-full rounded-full border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised)/0.46)] px-2 font-normal hover:bg-[hsl(var(--hover))]"
              >
                <span class="truncate">{{ note.title }}</span>
              </Badge>
            </button>
            <!-- A durable edge whose note no longer resolves stays visible as a tombstone. -->
            <Badge
              v-else
              variant="outline"
              class="h-7 max-w-56 rounded-full border-dashed border-[hsl(var(--border-subtle))] px-2 font-normal text-muted-foreground"
              data-testid="goal-knowledge-missing"
              :title="`${note.documentId} · ${t('goal.detail.knowledgeMissingReason')}`"
            >
              <span class="truncate line-through">{{ note.documentId }}</span>
              <span class="ml-1 shrink-0">{{ t('goal.detail.knowledgeMissing') }}</span>
            </Badge>
          </template>
          <LinkedCollectionExpander
            :key="goalId"
            :title="t('goal.list.knowledge')"
            :total="knowledgeCount"
            :load="loadLinkedKnowledge"
            :item-key="(note) => note.relationId"
            data-testid="goal-linked-knowledge"
          >
            <template #row="{ item: note }">
              <Button
                v-if="note.state === 'Resolved'"
                type="button"
                variant="ghost"
                class="h-auto min-h-8 w-full justify-start gap-2 px-2 py-1 text-left"
                :disabled="!openLocalVaultNote"
                @click="emit('open-knowledge', note.relativePath)"
              >
                <span class="min-w-0 flex-1 truncate" :title="note.title ?? undefined">{{
                  note.title
                }}</span>
                <time
                  class="shrink-0 text-xs text-muted-foreground"
                  :datetime="new Date(note.updatedAt ?? 0).toISOString()"
                  >{{ formatProductDateTime(note.updatedAt ?? 0) }}</time
                >
              </Button>
              <div v-else class="flex items-center gap-2 px-2 py-1">
                <Badge
                  variant="outline"
                  class="max-w-full rounded-full border-dashed border-[hsl(var(--border-subtle))] px-2 font-normal text-muted-foreground"
                  :title="`${note.documentId} · ${t('goal.detail.knowledgeMissingReason')}`"
                >
                  <span class="truncate line-through">{{ note.documentId }}</span>
                  <span class="ml-1 shrink-0">{{ t('goal.detail.knowledgeMissing') }}</span>
                </Badge>
              </div>
            </template>
          </LinkedCollectionExpander>
          <DropdownMenu>
            <DropdownMenuTrigger as-child>
              <Button
                variant="ghost"
                size="icon"
                class="h-7 w-7 rounded-full text-muted-foreground"
                :aria-label="t('goal.detail.addKnowledge')"
              >
                <Plus class="h-3.5 w-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" class="w-72">
              <GoalKnowledgeMenuItems
                :goal-id="goalId"
                :linked-document-ids="linkedKnowledgeDocumentIds"
                :disabled="disabled"
                @changed="emit('knowledge-changed')"
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </ProductMetadataRow>

      <ProductMetadataRow
        v-if="reviewCount > 0"
        :label="t('goal.list.reviews')"
        data-testid="goal-reviews-row"
      >
        <div class="flex min-w-0 flex-wrap items-center gap-1.5">
          <button type="button" class="max-w-72" @click="emit('open-latest-review')">
            <Badge
              variant="outline"
              class="h-7 max-w-full rounded-full border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface-raised)/0.46)] px-2 font-normal hover:bg-[hsl(var(--hover))]"
            >
              <span class="truncate">{{ latestReviewText }}</span>
            </Badge>
          </button>
          <Badge
            v-if="reviewCount > 1"
            variant="secondary"
            class="h-7 rounded-full px-2 font-normal"
          >
            +{{ reviewCount - 1 }}
          </Badge>
          <Button
            variant="ghost"
            size="icon"
            class="h-7 w-7 rounded-full text-muted-foreground"
            :aria-label="t('goal.detail.addReview')"
            @click="emit('open-review-create')"
          >
            <Plus class="h-3.5 w-3.5" />
          </Button>
        </div>
      </ProductMetadataRow>
    </div>

    <p v-if="mutationError || labelCreateError" role="alert" class="text-sm text-destructive">
      {{ mutationError || labelCreateError }}
    </p>
  </article>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  BellRing,
  CalendarRange,
  History,
  ListTodo,
  NotebookText,
  Plus,
  Tag,
  Trash2,
} from '@lucide/vue';
import {
  Badge,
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
import {
  goalTimeframeEndBoundary,
  goalTimeframeStartBoundary,
  type GoalReminderConfigDTO,
  type GoalStatus,
  type GoalTimeframe,
  type ReminderTrigger,
} from '@memoflow/goal-contracts';
import type { PlatformLabelOption } from '@memoflow/ui-host-contracts';
import { useGoalUiHost } from '../goal-ui-host';
import GoalReminderMenuItems from '../components/GoalReminderMenuItems.vue';
import GoalKnowledgeMenuItems from '../components/GoalKnowledgeMenuItems.vue';
import LinkedCollectionExpander from '../components/LinkedCollectionExpander.vue';
import GoalStatusPicker from '../components/GoalStatusPicker.vue';
import GoalTimeframePicker from '../components/GoalTimeframePicker.vue';
import { reminderTriggerKey, reminderTriggerLabel } from '../views/goal-detail-pure';
import type { GoalDetailTaskPreviewItem, KnowledgePreviewItem } from '../views/goal-detail-pure';

const goalHost = useGoalUiHost();
const { formatProductDateTime } = goalHost;
const {
  ProductAutoTextarea,
  ProductEntityIdentity,
  ProductMetadataRow,
  ProductMoreProperties,
  LabelCommandPanel,
} = goalHost.components;

const props = defineProps<{
  goal: { id: string; name: string; status: GoalStatus; archivedAt?: unknown };
  goalId: string;
  disabled: boolean;
  nameDraft: string;
  summaryDraft: string;
  startDraft: GoalTimeframe | null;
  targetDraft: GoalTimeframe | null;
  labelIdsDraft: string[];
  reminderConfigDraft: GoalReminderConfigDTO | null;
  showStartEditor: boolean;
  showTargetEditor: boolean;
  showLabelsEditor: boolean;
  labelsPopoverOpen: boolean;
  labelsLoading: boolean;
  labelOptions: PlatformLabelOption[];
  selectedLabelOptions: Array<{ id: string; name: string; color?: string | null }>;
  pendingReminderTriggers: ReminderTrigger[];
  hasMorePropertiesMenuItems: boolean;
  pastTarget: boolean;
  taskCount: number;
  taskPreviewItems: readonly GoalDetailTaskPreviewItem[];
  knowledgeCount: number;
  knowledgePreviewItems: readonly KnowledgePreviewItem[];
  linkedKnowledgeDocumentIds: string[];
  reviewCount: number;
  latestReviewText: string;
  openLocalVaultNote: ((relativePath: string) => Promise<boolean>) | undefined;
  loadLinkedTasks: () => Promise<readonly GoalDetailTaskPreviewItem[]>;
  loadLinkedKnowledge: () => Promise<readonly KnowledgePreviewItem[]>;
  taskStateLabel: (task: GoalDetailTaskPreviewItem) => string;
  mutationError: string | null;
  labelCreateError: string | null;
}>();

const emit = defineEmits<{
  'save-name': [];
  'save-summary': [];
  'reset-drafts': [];
  'change-status': [GoalStatus];
  'save-start': [GoalTimeframe | null];
  'save-target': [GoalTimeframe | null];
  'save-reminder-config': [GoalReminderConfigDTO | null];
  'open-custom-reminder-picker': [];
  'show-start-editor': [];
  'show-target-editor': [];
  'toggle-label-selection': [string];
  'open-labels-editor': [];
  'save-label-ids': [string[]];
  'create-and-select-label': [string];
  'create-task-for-goal': [];
  'knowledge-changed': [];
  'open-review-create': [];
  'remove-reminder-trigger': [ReminderTrigger];
  'open-knowledge': [string | null];
  'open-task': [string];
  'open-latest-review': [];
  'update:name-draft': [string];
  'update:summary-draft': [string];
  'update:labels-popover-open': [boolean];
}>();

const { t } = useI18n();

const nameDraftModel = computed({
  get: () => props.nameDraft,
  set: (value: string) => emit('update:name-draft', value),
});
const summaryDraftModel = computed({
  get: () => props.summaryDraft,
  set: (value: string) => emit('update:summary-draft', value),
});
const labelsPopoverOpenModel = computed({
  get: () => props.labelsPopoverOpen,
  set: (value: boolean) => emit('update:labels-popover-open', value),
});

function blurKeyboardTarget(event: KeyboardEvent): void {
  (event.currentTarget as HTMLTextAreaElement | null)?.blur();
}

function reminderTriggerLabelText(trigger: ReminderTrigger): string {
  return reminderTriggerLabel(trigger, formatProductDateTime, t);
}
</script>

<template>
  <div class="flex h-full min-h-0 flex-col overflow-hidden" data-testid="goal-list-view">
    <ScrollArea
      class="min-h-0 flex-1 px-4 @2xl/panel:px-6"
      data-testid="goal-list-scroll"
      data-scroll-host="goal-list"
    >
      <div class="w-full py-2">
        <Transition name="content-fade">
          <div v-if="isLoading" class="divide-y" data-testid="goal-list-skeleton">
            <div v-for="i in 6" :key="i" class="space-y-3 py-4">
              <div class="flex justify-between gap-4">
                <Skeleton class="h-5 w-2/5" />
                <Skeleton class="h-5 w-12" />
              </div>
              <Skeleton class="h-2 w-full" />
              <Skeleton class="h-3 w-1/3" />
            </div>
          </div>

          <div
            v-else-if="goals.length > 0"
            ref="list"
            v-keyboard-list="{ selectable: true }"
            data-testid="goal-list"
          >
            <div
              class="hidden grid-cols-[minmax(0,1fr)_6.5rem_8.5rem_10rem] items-center gap-x-6 border-b border-[hsl(var(--border-subtle))] px-3 py-2 pr-12 text-[11px] font-medium text-muted-foreground @2xl/panel:grid"
              data-testid="goal-list-column-header"
            >
              <span>{{ t('goal.list.goalColumn') }}</span>
              <span>{{ t('goal.list.keyResultsColumn') }}</span>
              <span>{{ t('goal.list.targetColumn') }}</span>
              <div class="grid grid-cols-[2.5rem_5rem] items-center gap-2">
                <span class="text-right">{{ t('goal.list.progressColumn') }}</span>
                <span aria-hidden="true" />
              </div>
            </div>

            <GoalProgressRow
              v-for="goal in goals"
              :key="goal.id"
              :goal="goal"
              @view="handleViewGoal(goal)"
              @edit="handleEditGoal(goal)"
              @delete="handleDeleteGoal(String(goal.id))"
            />
          </div>

          <div v-else>
            <AppEmptyState
              v-if="systemView === 'active'"
              :icon="Target"
              :title="t('goal.list.noGoalsFound')"
              :description="t('goal.list.createToStart')"
              :action-label="t('goal.list.createGoal')"
              testid="goals-empty-state"
              @action="openCreate"
            />
            <AppEmptyState
              v-else
              :icon="Target"
              :title="t('goal.list.viewEmpty')"
              :description="t('goal.list.viewEmptyDescription')"
              :action-label="emptyViewAction.label"
              testid="goals-view-empty"
              @action="emptyViewAction.run()"
            />
          </div>
        </Transition>
      </div>
    </ScrollArea>

    <AlertDialog
      :open="deleteConflict !== null"
      @update:open="(open: boolean) => !open && dismissDeleteConflict()"
    >
      <AlertDialogContent data-testid="goal-delete-conflict-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{{ t('goal.list.deleteBlockedTitle') }}</AlertDialogTitle>
          <AlertDialogDescription>
            {{ t('goal.list.deleteBlockedDescription', { count: deleteConflict?.count ?? 0 }) }}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul
          class="flex max-h-64 flex-col gap-2 overflow-y-auto scrollbar-gutter-stable"
          data-testid="goal-delete-conflict-list"
        >
          <li
            v-for="binding in deleteConflict?.bindings ?? []"
            :key="binding.taskPlanId"
            class="flex items-center justify-between gap-4 rounded-md border px-3 py-2"
          >
            <span class="min-w-0 truncate text-sm">{{ binding.title }}</span>
            <span class="shrink-0 text-xs text-muted-foreground">
              {{ bindingStatusLabel(binding.status) }}
            </span>
          </li>
        </ul>
        <p class="text-xs text-muted-foreground">{{ t('goal.list.deleteBlockedHint') }}</p>
        <AlertDialogFooter>
          <Button data-testid="goal-delete-conflict-close" @click="dismissDeleteConflict">
            {{ t('common.close') }}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    <GoalCompletionPrompt :goals="goals" :complete-goal="completeGoal" />
  </div>
</template>

<script setup lang="ts">
import { useGoalUiHost } from '../goal-ui-host';
const goalHost = useGoalUiHost();
const { vKeyboardList } = goalHost;
const { AppEmptyState } = goalHost.components;

import { computed, onActivated, onDeactivated, ref, watchEffect, type Ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { Target } from '@lucide/vue';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  ScrollArea,
  Skeleton,
  useConfirm,
  useListAutoAnimate,
} from '@memoflow/ui-vue-shadcn';
import GoalProgressRow from '../components/GoalProgressRow.vue';
import GoalCompletionPrompt from '../components/GoalCompletionPrompt.vue';

import { useGoal } from '../composables/useGoal';
import type { GoalClientDTO } from '@memoflow/goal-contracts';

const { t } = useI18n();
const router = useRouter();
const route = useRoute();
// AutoAnimate polls each row. Detach its controller while the DOM is cached.
const list = ref<HTMLElement | null>(null);
const active = ref(true);
const [animatedList]: [Ref<HTMLElement | null>, (enabled: boolean) => void] = useListAutoAnimate();
watchEffect(() => {
  animatedList.value = active.value ? list.value : null;
});
onDeactivated(() => {
  active.value = false;
});
onActivated(() => {
  active.value = true;
});
const {
  goals,
  isLoading,
  systemView,
  deleteGoal,
  completeGoal,
  deleteConflict,
  dismissDeleteConflict,
  setSystemView,
  hasActiveFilter,
  clearFilters,
} = useGoal();

function bindingStatusLabel(status: string): string {
  if (status === 'Paused') return t('task.management.planState.paused');
  if (status === 'Active') return t('task.management.planState.active');
  return status;
}

const emptyViewAction = computed<{ label: string; run: () => void }>(() => {
  if (hasActiveFilter.value) return { label: t('goal.list.clearFilters'), run: clearFilters };
  if (systemView.value !== 'all') {
    return { label: t('goal.list.viewAllGoals'), run: () => setSystemView('all') };
  }
  return { label: t('goal.list.createGoal'), run: openCreate };
});

function openCreate() {
  openGoalEditor('create');
}

function openGoalEditor(mode: 'create' | 'edit', goalId?: string) {
  const query = { ...route.query };
  delete query.dialog;
  delete query.goalId;
  void router.push({
    name: 'goal-list',
    query: { ...query, goalForm: mode, ...(goalId ? { goalId } : {}) },
    hash: route.hash,
  });
}
function handleViewGoal(goal: GoalClientDTO) {
  void router.push({ name: 'goal-detail', params: { id: goal.id } });
}
function handleEditGoal(goal: GoalClientDTO) {
  openGoalEditor('edit', String(goal.id));
}
async function handleDeleteGoal(id: string) {
  const confirmed = await useConfirm({
    title: t('goal.list.confirmDeleteTitle'),
    description: t('goal.list.confirmDelete'),
    confirmText: t('common.delete'),
    cancelText: t('common.cancel'),
    variant: 'destructive',
  });
  if (confirmed) await deleteGoal(id);
}
</script>

import { computed, onMounted, watch } from 'vue';
import { useGoalHomeSummary } from '@memoflow/goal-ui';
import { useTaskCapsuleCount } from '@memoflow/task-ui';
import { useRoutinePendingCount } from '@memoflow/routine-ui';
import { deriveScheduleCapsuleGroups, useCalendarView } from '@memoflow/schedule-ui';
import { useScheduleUiHost } from '@memoflow/schedule-ui/host';
import { useKnowledgeChangeCount } from '@memoflow/repository-ui';
import { useScheduleCapsuleClock } from './useScheduleCapsuleClock';

/**
 * Live module counts for the shell's capsule badges.
 *
 * Each count is read from the owning module's existing server-state source —
 * the same composable/query the quick panel uses — so no new statistics query
 * exists here. The shell reads them reactively; identity changes and owner
 * invalidations flow through the same caches as before.
 */
export function useCapsuleBadgeCounts() {
  const goal = useGoalHomeSummary();
  const task = useTaskCapsuleCount();
  const routine = useRoutinePendingCount();

  // Schedule badge: same Planner projection + grouping the Schedule capsule renders.
  const scheduleHost = useScheduleUiHost();
  const calendar = useCalendarView();
  const nowMs = useScheduleCapsuleClock();
  const schedule = computed(() =>
    deriveScheduleCapsuleGroups(
      calendar.projections.value,
      calendar.capsuleEvents.value,
      nowMs.value,
      scheduleHost,
    ).reduce((total, group) => total + group.rows.length, 0),
  );
  function loadSchedule(): void {
    void calendar.ensureTodayLoaded(nowMs.value);
  }
  onMounted(loadSchedule);
  // Shared clock tick: regroup at time boundaries and roll the window at midnight.
  watch(nowMs, loadSchedule);

  const knowledge = useKnowledgeChangeCount();

  // Goal summary is cache-aware and only refetches when stale/invalidated.
  onMounted(() => {
    void goal.ensure();
  });

  return {
    goal: computed(() => goal.activeCount.value),
    task: task.count,
    routine: routine.count,
    schedule,
    knowledge: knowledge.count,
  };
}

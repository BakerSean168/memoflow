import { ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskOccurrenceClientDTO } from '@memoflow/task-contracts';
import { useTaskCompletionTransition } from './useTaskCompletionTransition';

function makeOccurrence(
  id: string,
  status: TaskOccurrenceClientDTO['status'] = 'Pending',
): TaskOccurrenceClientDTO {
  return {
    id: id as TaskOccurrenceClientDTO['id'],
    planId: 'plan-1' as TaskOccurrenceClientDTO['planId'],
    accountId: 'acc-1' as TaskOccurrenceClientDTO['accountId'],
    status,
    scheduleSnapshot: {
      date: '2026-12-12',
      timing: { kind: 'AllDay' },
      timezone: 'Asia/Shanghai',
    },
    dueAt: Date.now(),
    isOverdue: false,
    checklistState: [],
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as TaskOccurrenceClientDTO;
}

describe('useTaskCompletionTransition', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not animate occurrences that are already Completed on initial load', () => {
    const items = ref([makeOccurrence('occ-1', 'Completed')]);
    const transition = useTaskCompletionTransition({
      occurrences: items,
      resolveGroup: (item) => (item.status === 'Completed' ? 'done' : 'today'),
    });

    expect(transition.isCompleting('occ-1')).toBe(false);
    expect(transition.getPhase('occ-1')).toBeNull();
    expect(transition.getEffectiveGroup(items.value[0])).toBe('done');
  });

  it('holds the captured group through strikethrough and leaving phases before releasing', () => {
    const items = ref([makeOccurrence('occ-1', 'Pending')]);
    const transition = useTaskCompletionTransition({
      occurrences: items,
      resolveGroup: (item) => (item.status === 'Completed' ? 'done' : 'today'),
      strikeDurationMs: 340,
      leaveDurationMs: 280,
    });

    items.value = [makeOccurrence('occ-1', 'Completed')];

    expect(transition.isCompleting('occ-1')).toBe(true);
    expect(transition.getPhase('occ-1')).toBe('strikethrough');
    expect(transition.getEffectiveGroup(items.value[0])).toBe('today');

    vi.advanceTimersByTime(340);
    expect(transition.getPhase('occ-1')).toBe('leaving');
    expect(transition.getEffectiveGroup(items.value[0])).toBe('today');

    vi.advanceTimersByTime(280);
    expect(transition.isCompleting('occ-1')).toBe(false);
    expect(transition.getPhase('occ-1')).toBeNull();
    expect(transition.getEffectiveGroup(items.value[0])).toBe('done');
  });

  it('skips leaving phase when item stays in the same group', () => {
    const items = ref([makeOccurrence('occ-1', 'Pending')]);
    const transition = useTaskCompletionTransition({
      occurrences: items,
      resolveGroup: () => 'today',
      strikeDurationMs: 340,
      leaveDurationMs: 280,
    });

    items.value = [makeOccurrence('occ-1', 'Completed')];

    expect(transition.getPhase('occ-1')).toBe('strikethrough');
    vi.advanceTimersByTime(340);
    expect(transition.isCompleting('occ-1')).toBe(false);
    expect(transition.getPhase('occ-1')).toBeNull();
  });

  it('cancels animation immediately if uncompleted during the window', () => {
    const items = ref([makeOccurrence('occ-1', 'Pending')]);
    const transition = useTaskCompletionTransition({
      occurrences: items,
      resolveGroup: (item) => (item.status === 'Completed' ? 'done' : 'today'),
    });

    items.value = [makeOccurrence('occ-1', 'Completed')];
    expect(transition.isCompleting('occ-1')).toBe(true);

    items.value = [makeOccurrence('occ-1', 'Pending')];
    expect(transition.isCompleting('occ-1')).toBe(false);
    expect(transition.getPhase('occ-1')).toBeNull();
  });

  it('plays restoring and leaving phases when undoing a settled Completed occurrence', () => {
    const items = ref([makeOccurrence('occ-1', 'Completed')]);
    const transition = useTaskCompletionTransition({
      occurrences: items,
      resolveGroup: (item) => (item.status === 'Completed' ? 'done' : 'today'),
      restoreDurationMs: 300,
      leaveDurationMs: 200,
    });

    items.value = [makeOccurrence('occ-1', 'Pending')];

    expect(transition.isCompleting('occ-1')).toBe(true);
    expect(transition.getPhase('occ-1')).toBe('restoring');
    expect(transition.getEffectiveGroup(items.value[0])).toBe('done');

    vi.advanceTimersByTime(300);
    expect(transition.getPhase('occ-1')).toBe('leaving');
    expect(transition.getEffectiveGroup(items.value[0])).toBe('done');

    vi.advanceTimersByTime(200);
    expect(transition.isCompleting('occ-1')).toBe(false);
    expect(transition.getPhase('occ-1')).toBeNull();
    expect(transition.getEffectiveGroup(items.value[0])).toBe('today');
  });
});

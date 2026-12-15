import {
  getCurrentScope,
  onScopeDispose,
  shallowRef,
  toValue,
  watch,
  type MaybeRefOrGetter,
} from 'vue';
import type { TaskOccurrenceClientDTO } from '@memoflow/task-contracts';

export type TaskCompletionAnimationPhase = 'strikethrough' | 'restoring' | 'leaving';

export interface TaskCompletionTransitionEntry<G> {
  phase: TaskCompletionAnimationPhase;
  capturedGroup: G;
  willLeave: boolean;
}

export interface UseTaskCompletionTransitionOptions<G> {
  occurrences: MaybeRefOrGetter<readonly TaskOccurrenceClientDTO[]>;
  resolveGroup: (occurrence: TaskOccurrenceClientDTO) => G;
  shouldLeave?: (occurrence: TaskOccurrenceClientDTO, capturedGroup: G) => boolean;
  strikeDurationMs?: number;
  restoreDurationMs?: number;
  leaveDurationMs?: number;
}

const OPEN_STATUSES = new Set<TaskOccurrenceClientDTO['status']>(['Pending', 'InProgress']);

function prefersReducedMotion(): boolean {
  return Boolean(
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)')?.matches,
  );
}

/**
 * Decouples the visual task-completion animation window from immediate store updates.
 *
 * Store/query state updates synchronously when completion succeeds so counters and
 * progress bars reflect the new state right away, while the row stays anchored in
 * its captured group during the checkmark/strikethrough/collapse sequence.
 */
export function useTaskCompletionTransition<G>(options: UseTaskCompletionTransitionOptions<G>) {
  const strikeDurationMs = options.strikeDurationMs ?? 520;
  const restoreDurationMs = options.restoreDurationMs ?? 360;
  const leaveDurationMs = options.leaveDurationMs ?? 240;

  const entries = shallowRef(new Map<string, TaskCompletionTransitionEntry<G>>());
  const snapshots = shallowRef(new Map<string, TaskOccurrenceClientDTO>());
  const lastKnownStatus = new Map<string, TaskOccurrenceClientDTO['status']>();
  const lastKnownGroup = new Map<string, G>();
  const timersById = new Map<string, ReturnType<typeof setTimeout>[]>();
  let initialized = false;

  function clearTimers(id: string) {
    const timers = timersById.get(id);
    if (!timers) return;
    for (const timer of timers) clearTimeout(timer);
    timersById.delete(id);
  }

  function updateEntries(mutator: (draft: Map<string, TaskCompletionTransitionEntry<G>>) => void) {
    const next = new Map(entries.value);
    mutator(next);
    entries.value = next;
  }

  watch(
    () => toValue(options.occurrences),
    (list) => {
      if (!initialized) {
        initialized = true;
        for (const item of list) {
          const id = String(item.id);
          lastKnownStatus.set(id, item.status);
          lastKnownGroup.set(id, options.resolveGroup(item));
        }
        return;
      }

      const reduced = prefersReducedMotion();
      for (const item of list) {
        const id = String(item.id);
        const prevStatus = lastKnownStatus.get(id);
        const prevGroup = lastKnownGroup.get(id);

        if (prevStatus && OPEN_STATUSES.has(prevStatus) && item.status === 'Completed') {
          if (!reduced) {
            clearTimers(id);
            const capturedGroup = prevGroup ?? options.resolveGroup(item);
            const willLeave = options.shouldLeave
              ? options.shouldLeave(item, capturedGroup)
              : options.resolveGroup(item) !== capturedGroup;

            updateEntries((draft) => {
              draft.set(id, { phase: 'strikethrough', capturedGroup, willLeave });
            });
            const nextSnapshots = new Map(snapshots.value);
            nextSnapshots.set(id, item);
            snapshots.value = nextSnapshots;

            const timers: ReturnType<typeof setTimeout>[] = [];
            if (willLeave) {
              timers.push(
                setTimeout(() => {
                  const current = entries.value.get(id);
                  if (!current) return;
                  updateEntries((draft) => {
                    draft.set(id, { ...current, phase: 'leaving' });
                  });
                }, strikeDurationMs),
              );
              timers.push(
                setTimeout(() => {
                  clearTimers(id);
                  updateEntries((draft) => {
                    draft.delete(id);
                  });
                  const pruned = new Map(snapshots.value);
                  pruned.delete(id);
                  snapshots.value = pruned;
                  lastKnownGroup.set(id, options.resolveGroup(item));
                }, strikeDurationMs + leaveDurationMs),
              );
            } else {
              timers.push(
                setTimeout(() => {
                  clearTimers(id);
                  updateEntries((draft) => {
                    draft.delete(id);
                  });
                  const pruned = new Map(snapshots.value);
                  pruned.delete(id);
                  snapshots.value = pruned;
                  lastKnownGroup.set(id, options.resolveGroup(item));
                }, strikeDurationMs),
              );
            }
            timersById.set(id, timers);
          }
        } else if (prevStatus === 'Completed' && item.status !== 'Completed') {
          const wasAnimatingCompletion = entries.value.has(id);
          clearTimers(id);
          if (wasAnimatingCompletion) {
            updateEntries((draft) => {
              draft.delete(id);
            });
            if (snapshots.value.has(id)) {
              const pruned = new Map(snapshots.value);
              pruned.delete(id);
              snapshots.value = pruned;
            }
          } else if (!reduced && OPEN_STATUSES.has(item.status)) {
            const capturedGroup = prevGroup ?? options.resolveGroup(item);
            const willLeave = options.shouldLeave
              ? options.shouldLeave(item, capturedGroup)
              : options.resolveGroup(item) !== capturedGroup;

            updateEntries((draft) => {
              draft.set(id, { phase: 'restoring', capturedGroup, willLeave });
            });
            const nextSnapshots = new Map(snapshots.value);
            nextSnapshots.set(id, item);
            snapshots.value = nextSnapshots;

            const timers: ReturnType<typeof setTimeout>[] = [];
            if (willLeave) {
              timers.push(
                setTimeout(() => {
                  const current = entries.value.get(id);
                  if (!current) return;
                  updateEntries((draft) => {
                    draft.set(id, { ...current, phase: 'leaving' });
                  });
                }, restoreDurationMs),
              );
              timers.push(
                setTimeout(() => {
                  clearTimers(id);
                  updateEntries((draft) => {
                    draft.delete(id);
                  });
                  const pruned = new Map(snapshots.value);
                  pruned.delete(id);
                  snapshots.value = pruned;
                  lastKnownGroup.set(id, options.resolveGroup(item));
                }, restoreDurationMs + leaveDurationMs),
              );
            } else {
              timers.push(
                setTimeout(() => {
                  clearTimers(id);
                  updateEntries((draft) => {
                    draft.delete(id);
                  });
                  const pruned = new Map(snapshots.value);
                  pruned.delete(id);
                  snapshots.value = pruned;
                  lastKnownGroup.set(id, options.resolveGroup(item));
                }, restoreDurationMs),
              );
            }
            timersById.set(id, timers);
          }
        }

        lastKnownStatus.set(id, item.status);
        if (!entries.value.has(id)) {
          lastKnownGroup.set(id, options.resolveGroup(item));
        }
      }
    },
    { immediate: true, flush: 'sync', deep: true },
  );

  if (getCurrentScope()) {
    onScopeDispose(() => {
      for (const id of [...timersById.keys()]) clearTimers(id);
    });
  }

  function isCompleting(id: string): boolean {
    return entries.value.has(id);
  }

  function getPhase(id: string): TaskCompletionAnimationPhase | null {
    return entries.value.get(id)?.phase ?? null;
  }

  function getEffectiveGroup(occurrence: TaskOccurrenceClientDTO): G {
    const entry = entries.value.get(String(occurrence.id));
    return entry ? entry.capturedGroup : options.resolveGroup(occurrence);
  }

  function mergeAnimating(list: readonly TaskOccurrenceClientDTO[]): TaskOccurrenceClientDTO[] {
    if (snapshots.value.size === 0) return [...list];
    const present = new Set(list.map((item) => String(item.id)));
    const retained: TaskOccurrenceClientDTO[] = [];
    for (const [id, snapshot] of snapshots.value.entries()) {
      if (entries.value.has(id) && !present.has(id)) {
        retained.push(snapshot);
      }
    }
    return retained.length > 0 ? [...list, ...retained] : [...list];
  }

  return {
    isCompleting,
    getPhase,
    getEffectiveGroup,
    mergeAnimating,
  };
}

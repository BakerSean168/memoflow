import type { ComposerTranslation } from 'vue-i18n';
import type { TaskOccurrenceClientDTO, TaskPlanClientDTO } from '@memoflow/task-contracts';
import type { TaskUiProductTimePort } from '../task-ui-host';

export type TaskOccurrenceSort = 'time' | 'status' | 'title';

/**
 * UI-derived status filter for the Today workbench.
 *
 * `overdue` is not a TaskOccurrenceStatus: it is the derived "unresolved and past
 * its canonical dueAt" fact (ADR-057). Keeping it out of the persisted enum means
 * the filter can never write a state or leak history into Missed.
 */
export type TaskOccurrenceStatusFilter = 'all' | 'overdue' | TaskOccurrenceClientDTO['status'];

export const TASK_OCCURRENCE_STATUS_FILTERS: readonly TaskOccurrenceStatusFilter[] = [
  'all',
  'overdue',
  'Pending',
  'InProgress',
  'Completed',
  'Missed',
  'Skipped',
];

const OPEN_STATUSES = new Set<TaskOccurrenceClientDTO['status']>(['Pending', 'InProgress']);

const STATUS_ORDER: Readonly<Record<TaskOccurrenceClientDTO['status'], number>> = {
  InProgress: 0,
  Pending: 1,
  Missed: 2,
  Skipped: 3,
  Completed: 4,
};

export function getTaskOccurrenceDueAt(instance: TaskOccurrenceClientDTO): number {
  return instance.dueAt;
}

export function isTaskOccurrenceOverdue(
  instance: TaskOccurrenceClientDTO,
  now = Date.now(),
): boolean {
  return (
    OPEN_STATUSES.has(instance.status) &&
    (instance.isOverdue || getTaskOccurrenceDueAt(instance) < now)
  );
}

export function isTaskOccurrenceOnTodaySurface(
  instance: TaskOccurrenceClientDTO,
  host: TaskUiProductTimePort,
  now = Date.now(),
): boolean {
  if (host.isSameDayMs(instance.dueAt, now) || isTaskOccurrenceOverdue(instance, now)) {
    return true;
  }
  // An overdue occurrence completed today belongs to the Today surface
  // ("completed today") even though its due day is in the past and it is
  // no longer open, so neither check above can claim it.
  return (
    instance.status === 'Completed' &&
    instance.result?.kind === 'Completed' &&
    host.isSameDayMs(instance.result.recordedAt, now)
  );
}

/**
 * Overdue section membership: unresolved and past its canonical dueAt.
 *
 * An occurrence whose due time already passed today belongs here as well, so the
 * Today section below never renders the same row twice. This is a display rule
 * only; the persisted status stays Pending/InProgress.
 */
export function isTaskOccurrenceInOverdueGroup(
  instance: TaskOccurrenceClientDTO,
  now = Date.now(),
): boolean {
  return isTaskOccurrenceOverdue(instance, now);
}

/** Today section membership: on Today but not already claimed by the overdue group. */
export function isTaskOccurrenceInTodayGroup(
  instance: TaskOccurrenceClientDTO,
  host: TaskUiProductTimePort,
  now = Date.now(),
): boolean {
  return (
    isTaskOccurrenceOnTodaySurface(instance, host, now) && !isTaskOccurrenceOverdue(instance, now)
  );
}

/**
 * Split Today-surface occurrences into the overdue-first sections.
 *
 * Dedupe is by occurrence id with the overdue section winning, so a caller that
 * merges several reads (bounded day + historical open) can never double render.
 */
export function groupTaskOccurrencesForToday(
  occurrences: readonly TaskOccurrenceClientDTO[],
  host: TaskUiProductTimePort,
  now = Date.now(),
): {
  overdue: TaskOccurrenceClientDTO[];
  today: TaskOccurrenceClientDTO[];
} {
  const seen = new Set<string>();
  const overdue: TaskOccurrenceClientDTO[] = [];
  const today: TaskOccurrenceClientDTO[] = [];
  for (const occurrence of occurrences) {
    const id = String(occurrence.id);
    if (seen.has(id)) continue;
    if (isTaskOccurrenceInOverdueGroup(occurrence, now)) {
      seen.add(id);
      overdue.push(occurrence);
    } else if (isTaskOccurrenceInTodayGroup(occurrence, host, now)) {
      seen.add(id);
      today.push(occurrence);
    }
  }
  return { overdue, today };
}

/**
 * Status-filter membership on the Today workbench.
 *
 * `all` stays scoped to the Today surface (today + unresolved overdue), `overdue`
 * matches only unresolved past-due facts, and the persisted statuses keep matching
 * their real value — Missed never absorbs history that was never confirmed missed.
 */
export function matchesTaskOccurrenceStatusFilter(
  instance: TaskOccurrenceClientDTO,
  filter: TaskOccurrenceStatusFilter,
  now = Date.now(),
): boolean {
  if (filter === 'all') return true;
  if (filter === 'overdue') return isTaskOccurrenceOverdue(instance, now);
  return instance.status === filter;
}

/** Unresolved occurrence count shared by Today and the shell capsule badge (#1305). */
export function countOpenTaskOccurrences(occurrences: readonly TaskOccurrenceClientDTO[]): number {
  const ids = new Set<string>();
  for (const occurrence of occurrences) {
    if (!OPEN_STATUSES.has(occurrence.status)) continue;
    ids.add(String(occurrence.id));
  }
  return ids.size;
}

export function getTaskOccurrenceStatusLabel(
  t: ComposerTranslation,
  instance: TaskOccurrenceClientDTO,
  now = Date.now(),
): string {
  if (isTaskOccurrenceOverdue(instance, now)) {
    return t('task.occurrence.status.overdue');
  }
  return t(`task.occurrence.status.${instance.status.toLowerCase()}`);
}

export function getTaskOccurrenceScheduleLabel(
  t: ComposerTranslation,
  instance: TaskOccurrenceClientDTO,
  host: TaskUiProductTimePort,
): string {
  const date = host.formatProductYmd(instance.scheduleSnapshot.date);
  const timing = instance.scheduleSnapshot.timing;
  if (timing.kind === 'At') {
    return t('task.occurrence.scheduleAt', { date, time: timing.time });
  }
  if (timing.kind === 'Window') {
    return t('task.occurrence.scheduleRange', {
      date,
      start: timing.start,
      end: timing.end,
    });
  }
  return t('task.occurrence.scheduleAllDay', { date });
}

export function getTaskOccurrencePosition(
  instance: TaskOccurrenceClientDTO,
  allInstances: readonly TaskOccurrenceClientDTO[],
  template?: Pick<TaskPlanClientDTO, 'occurrenceCount'> | null,
): { position: number; total: number } | null {
  const siblings = allInstances
    .filter((candidate) => candidate.planId === instance.planId)
    .slice()
    .sort((left, right) =>
      left.dueAt === right.dueAt
        ? String(left.id).localeCompare(String(right.id))
        : left.dueAt - right.dueAt,
    );
  const index = siblings.findIndex((candidate) => candidate.id === instance.id);
  if (index < 0) return null;
  return {
    position: index + 1,
    total: Math.max(template?.occurrenceCount ?? 0, siblings.length),
  };
}

export function sortTaskOccurrences(
  occurrences: readonly TaskOccurrenceClientDTO[],
  sort: TaskOccurrenceSort,
  titleFor: (planId: string) => string,
): TaskOccurrenceClientDTO[] {
  return occurrences.slice().sort((left, right) => {
    if (sort === 'status') {
      const byStatus = STATUS_ORDER[left.status] - STATUS_ORDER[right.status];
      if (byStatus !== 0) return byStatus;
    }
    if (sort === 'title') {
      const byTitle = titleFor(String(left.planId)).localeCompare(titleFor(String(right.planId)));
      if (byTitle !== 0) return byTitle;
    }
    return getTaskOccurrenceDueAt(left) - getTaskOccurrenceDueAt(right);
  });
}

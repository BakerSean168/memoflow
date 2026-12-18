import {
  GoalStatus,
  ReminderTriggerType,
  goalTimeframeEndBoundary,
  goalTimeframeLabel,
  goalTimeframeStartBoundary,
  isPastGoalTarget,
  type GoalReminderConfigDTO,
  type GoalReviewClientDTO,
  type KeyResultClientDTO,
  type ReminderTrigger,
  type GoalTimeframe,
  type UpdateGoalReq,
} from '@memoflow/goal-contracts';
import type {
  GoalWorkspaceKnowledgeContext,
  GoalWorkspaceReadModel,
  GoalWorkspaceTaskContext,
} from '@memoflow/goal-workspace-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { presentErrorMessage } from '@memoflow/transport-contracts/result';
import { addYmdDays } from '@memoflow/time';
import type { Ymd } from '@memoflow/shared-primitives';

export type GoalPatch = Omit<UpdateGoalReq, 'expectedVersion'>;

export const LINKED_COLLECTION_PAGE_SIZE = 100;

/** Minimal Task-owned projection row shown in Goal detail previews/expanders. */
export interface GoalDetailTaskPreviewItem {
  taskPlanId: string;
  name: string;
  status: string;
  outcome: string;
  dueAt: number | null;
}

/** Sorts incomplete key results first, then by the declared order. */
export function sortKeyResultsByCompletionAndOrder(
  keyResults: readonly KeyResultClientDTO[],
): KeyResultClientDTO[] {
  return [...keyResults].sort(
    (left, right) =>
      Number(left.isCompleted) - Number(right.isCompleted) || left.order - right.order,
  );
}

export function pickTaskCount(taskContext: GoalWorkspaceTaskContext | undefined): number {
  return taskContext?.availability === 'Available' ? (taskContext.summary?.total ?? 0) : 0;
}

export function pickTaskPreview(
  taskContext: GoalWorkspaceTaskContext | undefined,
): GoalDetailTaskPreviewItem[] {
  return taskContext?.availability === 'Available'
    ? (taskContext.preview.slice(0, 3) as GoalDetailTaskPreviewItem[])
    : [];
}

export function pickKnowledgeCount(knowledgeContext: GoalWorkspaceKnowledgeContext | undefined) {
  return knowledgeContext?.availability === 'Available'
    ? (knowledgeContext.summary?.total ?? 0)
    : 0;
}

export interface KnowledgePreviewItem {
  relationId: string;
  documentId: string;
  state: 'Resolved' | 'Missing';
  title: string | null;
  relativePath: string | null;
  updatedAt: number | null;
}

export function pickKnowledgePreview(
  knowledgeContext: GoalWorkspaceKnowledgeContext | undefined,
): KnowledgePreviewItem[] {
  return knowledgeContext?.availability === 'Available'
    ? knowledgeContext.preview.slice(0, 3).map((item) => ({
        relationId: item.relationId,
        documentId: item.documentId,
        state: item.state,
        // Union narrowing stays here so the template only reads plain fields.
        title: item.state === 'Resolved' ? item.title : null,
        relativePath: item.state === 'Resolved' ? item.relativePath : null,
        updatedAt: item.state === 'Resolved' ? item.updatedAt : null,
      }))
    : [];
}

export function pickLinkedKnowledgeDocumentIds(
  knowledgeContext: GoalWorkspaceKnowledgeContext | undefined,
): string[] {
  return knowledgeContext?.availability === 'Available'
    ? knowledgeContext.preview.map((item) => item.documentId)
    : [];
}

/** Incomplete tasks sort before achieved tasks; stable for equal outcomes. */
export function sortLinkedTasksByOutcome<T extends { outcome: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const aDone = a.outcome === 'Succeeded' ? 1 : 0;
    const bDone = b.outcome === 'Succeeded' ? 1 : 0;
    return aDone - bDone;
  });
}

export async function loadLinkedCollectionPages<T>(
  read: (request: {
    limit: number;
    offset: number;
  }) => Promise<Result<{ items: T[]; total: number }>>,
): Promise<T[]> {
  const items: T[] = [];
  do {
    const page = await read({ limit: LINKED_COLLECTION_PAGE_SIZE, offset: items.length });
    if (!page.ok) throw new Error(presentErrorMessage(page.error));
    items.push(...page.data.items);
    if (items.length >= page.data.total) return items;
    if (!page.data.items.length) throw new Error('Linked collection pagination did not advance');
  } while (true);
}

export function cloneReminderConfig(
  value: GoalReminderConfigDTO | null | undefined,
): GoalReminderConfigDTO | null {
  if (!value) return null;
  return {
    enabled: value.enabled,
    triggers: value.triggers.map((trigger) => ({ ...trigger })),
  };
}

/** Goal-level statuses that still accept a "past target" badge. */
export function isGoalPastTarget(
  goal: { status: GoalStatus; target?: GoalTimeframe | null } | null | undefined,
  todayYmd: Ymd,
): boolean {
  return (
    !!goal &&
    (goal.status === GoalStatus.Planned || goal.status === GoalStatus.InProgress) &&
    isPastGoalTarget(goal.target ?? null, todayYmd)
  );
}

export function reviewSurfaceStatus(value: {
  reviewDraftBusy: boolean;
  reviewSaveTransition: boolean;
  reviewDraftDirty: boolean;
}): 'clean' | 'dirty' | 'busy' {
  if (value.reviewDraftBusy || value.reviewSaveTransition) return 'busy';
  return value.reviewDraftDirty ? 'dirty' : 'clean';
}

export function pickSelectedLabelOptions(
  labelIds: readonly string[],
  catalog: ReadonlyArray<{ id: string; name: string; color?: string | null }>,
  goalLabels: ReadonlyArray<{ id: string; name: string; color?: string | null }>,
): Array<{ id: string; name: string; color?: string | null }> {
  const catalogById = new Map(catalog.map((option) => [option.id, option] as const));
  const goalLabelsById = new Map(
    goalLabels.map((label) => [label.id, { id: label.id, name: label.name, color: label.color }]),
  );
  return labelIds
    .map((id) => catalogById.get(id) ?? goalLabelsById.get(id))
    .filter(
      (option): option is { id: string; name: string; color?: string | null } => option != null,
    );
}

export function pickPendingReminderTriggers(
  reminderConfig: GoalReminderConfigDTO | null,
  start: GoalTimeframe | null,
  target: GoalTimeframe | null,
  now: number,
  combine: (ymd: string, time: string) => number | string | null | undefined,
): ReminderTrigger[] {
  if (!reminderConfig?.enabled) return [];
  return reminderConfig.triggers.filter((trigger) => {
    if (!trigger.enabled) return false;
    if (trigger.type === ReminderTriggerType.AbsoluteAt) {
      return trigger.value > now;
    }
    if (trigger.type === ReminderTriggerType.RemainingDays) {
      if (!target) return false;
      const reminderDay = addYmdDays(goalTimeframeEndBoundary(target), -trigger.value);
      if (start && reminderDay < goalTimeframeStartBoundary(start)) {
        return false;
      }
      const reminderAt = combine(reminderDay, '09:00');
      return reminderAt != null && Number(reminderAt) > now;
    }
    return true;
  });
}

export function reminderTriggerKey(trigger: ReminderTrigger): string {
  return `${trigger.type}:${String(trigger.value)}`;
}

export function hasMorePropertiesMenuItems(state: {
  startDraft: GoalTimeframe | null;
  targetDraft: GoalTimeframe | null;
  showStartEditor: boolean;
  showTargetEditor: boolean;
  showLabelsEditor: boolean;
  labelIdsDraft: readonly string[];
  pendingReminderCount: number;
  taskCount: number;
  knowledgeCount: number;
  reviewCount: number;
}): boolean {
  return (
    (!state.startDraft && !state.showStartEditor) ||
    (!state.targetDraft && !state.showTargetEditor) ||
    state.pendingReminderCount === 0 ||
    (state.labelIdsDraft.length === 0 && !state.showLabelsEditor) ||
    state.taskCount === 0 ||
    state.knowledgeCount === 0 ||
    state.reviewCount === 0
  );
}

export function latestReviewText(
  review: GoalReviewClientDTO | null | undefined,
  formatProductDate: (value: number) => string,
): string {
  if (!review) return '';
  return review.reflection?.trim() || formatProductDate(review.reviewedAt);
}

export function formatRecentProgressMeta(
  record: { authorship: string; comment?: string | null },
  t: (key: string) => string,
): string {
  const sourceLabel =
    record.authorship === 'Manual'
      ? t('goal.detail.recordSourceManual')
      : t('goal.detail.recordSourceTask');
  const rawComment = record.comment?.trim() ?? '';
  if (!rawComment) return sourceLabel;
  const cleanedComment =
    record.authorship === 'Manual'
      ? rawComment
      : rawComment.replace(/^任务计划完成[:：]\s*/, '').trim();
  if (!cleanedComment) return sourceLabel;
  return record.authorship === 'Manual'
    ? `${sourceLabel} · ${cleanedComment}`
    : `${sourceLabel}：${cleanedComment}`;
}

export function linkedTaskCount(
  taskContext: GoalWorkspaceTaskContext | undefined,
  keyResultId: string,
): number {
  if (taskContext?.availability !== 'Available') return 0;
  return (
    taskContext.summary.byKeyResult.find((item) => item.keyResultId === String(keyResultId))
      ?.total ?? 0
  );
}

export function formatShortYmd(ymd: string, locale: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  if (!y || !m || !d) return ymd;
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(
    new Date(y, m - 1, d),
  );
}

export function formatShortDateMs(ms: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(new Date(ms));
}

export function formatShortTarget(
  target: GoalTimeframe | null | undefined,
  locale: string,
  t: (key: string) => string,
): string {
  if (!target) return t('goal.dialog.krTrajectoryNotSet');
  if (target.kind === 'day') return formatShortYmd(target.date, locale);
  return goalTimeframeLabel(target, locale);
}

export function formatTarget(
  target: GoalTimeframe | null | undefined,
  locale: string,
  t: (key: string) => string,
): string {
  return target ? goalTimeframeLabel(target, locale) : t('goal.dialog.krTrajectoryNotSet');
}

export function krCompletionDelta(
  kr: Pick<KeyResultClientDTO, 'isCompleted' | 'target' | 'updatedAt'> & {
    target?: GoalTimeframe | null;
  },
  goalTarget: GoalTimeframe | null | undefined,
  locale: string,
): string | null {
  if (!kr.isCompleted) return null;
  const effectiveTarget = kr.target ?? goalTarget;
  if (!effectiveTarget) return null;
  const boundaryYmd = goalTimeframeEndBoundary(effectiveTarget);
  const [ty, tm, td] = boundaryYmd.split('-').map(Number);
  if (!ty || !tm || !td) return null;
  const actual = new Date(kr.updatedAt);
  const actualDayMs = Date.UTC(actual.getFullYear(), actual.getMonth(), actual.getDate());
  const targetDayMs = Date.UTC(ty, tm - 1, td);
  const diffDays = Math.round((targetDayMs - actualDayMs) / 86_400_000);
  const isZh = locale.toLowerCase().startsWith('zh');
  if (diffDays > 0) return isZh ? `提前 ${diffDays} 天` : `${diffDays}d early`;
  if (diffDays === 0) return isZh ? '按期达成' : 'On time';
  return isZh ? `延期 ${Math.abs(diffDays)} 天` : `${Math.abs(diffDays)}d late`;
}

export function reminderTriggerLabel(
  trigger: ReminderTrigger,
  formatProductDateTime: (value: number) => string,
  t: (key: string, params?: Record<string, unknown>) => string,
): string {
  if (trigger.type === ReminderTriggerType.AbsoluteAt) {
    return formatProductDateTime(trigger.value);
  }
  if (trigger.type === ReminderTriggerType.RemainingDays) {
    return trigger.value === 0
      ? t('goal.reminder.onTargetDay')
      : t('goal.reminder.daysBeforeTarget', { count: trigger.value });
  }
  return t('goal.reminder.progressPercent', { count: trigger.value });
}

export function goalDetailWorkspaceErrorKey(errorKind: string | null | undefined): string {
  return errorKind === 'not-found'
    ? 'goal.inspect.goalNotFound'
    : errorKind === 'forbidden'
      ? 'goal.inspect.goalForbidden'
      : 'goal.inspect.goalLoadFailed';
}

export function keyResultNameFrom(
  keyResults: readonly KeyResultClientDTO[],
  keyResultId: string,
  fallback: string,
): string {
  return keyResults.find((item) => String(item.id) === String(keyResultId))?.title ?? fallback;
}

/** Workspace-derived draft snapshot for the inline editor fields. */
export interface GoalInlineDrafts {
  name: string;
  summary: string;
  description: string;
  start: GoalTimeframe | null;
  target: GoalTimeframe | null;
  labelIds: string[];
  reminderConfig: GoalReminderConfigDTO | null;
}

export function goalInlineDrafts(
  goal: GoalWorkspaceReadModel['goal'] | null | undefined,
): GoalInlineDrafts | null {
  if (!goal) return null;
  return {
    name: goal.name,
    summary: goal.summary ?? '',
    description: goal.description ?? '',
    start: goal.start ? { ...goal.start } : null,
    target: goal.target ? { ...goal.target } : null,
    labelIds: goal.labels.map((label) => label.id),
    reminderConfig: cloneReminderConfig(goal.reminderConfig),
  };
}

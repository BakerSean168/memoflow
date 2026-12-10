import { decodeTaskGoalProgress, encodeTaskGoalProgress } from '../../task-goal-progress-codec';
/** Prisma TaskPlan mapper for the canonical vNext persistence shape. */

import type { TaskPlan as PrismaTaskPlan } from '@memoflow/database';
import { toDateOrNull } from '@memoflow/utils/shared';
import { IdentityId } from '@memoflow/utils/domain';
import type { ImportanceLevel } from '@memoflow/shared-primitives';
import {
  TaskPlanCompletionPolicy,
  TaskPlanOutcome,
  parsePersistedTaskPlanSchedule,
  TaskReminderConfigSchema,
  type TaskPlanCompletionPolicyValue,
  type TaskPlanOutcomeValue,
} from '@memoflow/task-contracts';
import { TaskPlan } from '../../../../domain/aggregates/task-plan';
import { TaskPlanId } from '../../../../domain/value-objects/task-plan-id';
import { TaskPlanStatus } from '../../../../domain/value-objects/task-plan-status';
import {
  ChecklistItemDefinition,
  TaskGoalBinding,
  TaskPlanSchedule,
  TaskReminderConfig,
} from '../../../../domain/value-objects';

/** Prisma Date/DateTime -> Instant (epoch ms). Required fields never null. */
function requiredInstant(value: Date | string | number | null | undefined): number {
  if (value instanceof Date) return value.getTime();
  if (value == null) return Date.now();
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : Date.now();
}

/** Prisma Date/DateTime -> Instant | null. */
function optionalInstant(value: Date | string | number | null | undefined): number | null {
  if (value == null) return null;
  if (value instanceof Date) return value.getTime();
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export class PrismaTaskPlanMapper {
  static toDomain(data: PrismaTaskPlan): TaskPlan {
    const schedule = TaskPlanSchedule.create(parsePersistedTaskPlanSchedule(data.schedule));
    const reminderConfig = data.reminderConfig
      ? TaskReminderConfig.fromDTO(TaskReminderConfigSchema.parse(JSON.parse(data.reminderConfig)))
      : null;

    const hasGoalBinding =
      data.goalId != null ||
      data.keyResultId != null ||
      data.goalRecordValue != null ||
      data.goalProgressTrigger != null ||
      data.goalProgressMode != null ||
      data.goalSuggestedValue != null;
    const goalBinding = hasGoalBinding
      ? TaskGoalBinding.fromDTO({
          goalId: data.goalId,
          keyResultId: data.keyResultId,
          progressRule: decodeTaskGoalProgress({
            mode: data.goalProgressMode,
            value: data.goalRecordValue,
            trigger: data.goalProgressTrigger,
            suggestedValue: data.goalSuggestedValue,
          }),
        } as Parameters<typeof TaskGoalBinding.fromDTO>[0])
      : null;

    const checklist = data.checklist
      ? (JSON.parse(data.checklist) as Array<{ id: string; title: string; order: number }>).map(
          (item) => ChecklistItemDefinition.of(item.title, item.order, item.id),
        )
      : [];

    return TaskPlan.load({
      id: TaskPlanId.of(data.id),
      identityId: IdentityId.of(data.identityId),
      title: data.name,
      description: data.description,
      schedule,
      reminderConfig,
      importance: data.importance as ImportanceLevel,
      goalBinding,
      checklist,
      status: data.status as TaskPlanStatus,
      outcome: (data.outcome ?? TaskPlanOutcome.Open) as TaskPlanOutcomeValue,
      completionPolicy: (data.completionPolicy ??
        TaskPlanCompletionPolicy.AllowCorrection) as TaskPlanCompletionPolicyValue,
      closedAt: optionalInstant(data.closedAt),
      archivedAt: optionalInstant(data.archivedAt),
      abandonedReason: data.abandonedReason ?? null,
      version: data.version,
      createdAt: requiredInstant(data.createdAt),
      updatedAt: requiredInstant(data.updatedAt),
      deletedAt: optionalInstant(data.deletedAt),
    });
  }

  static toPersistence(plan: TaskPlan) {
    const dto = plan.toServerDTO();
    return {
      identityId: dto.identityId,
      name: dto.name,
      description: dto.description,
      status: dto.status,
      outcome: dto.outcome,
      completionPolicy: dto.completionPolicy,
      closedAt: toDateOrNull(dto.closedAt),
      archivedAt: toDateOrNull(dto.archivedAt),
      abandonedReason: dto.abandonedReason,
      importance: dto.importance,
      schedule: dto.schedule,
      reminderConfig: dto.reminderConfig ? JSON.stringify(dto.reminderConfig) : null,
      goalId: dto.goalBinding?.goalId ?? null,
      keyResultId: dto.goalBinding?.keyResultId ?? null,
      ...encodeTaskGoalProgress(dto.goalBinding?.progressRule),
      checklist: dto.checklist.length ? JSON.stringify(dto.checklist) : null,
      version: dto.version,
      deletedAt: toDateOrNull(dto.deletedAt),
    };
  }

  static toDomainList(rows: PrismaTaskPlan[]): TaskPlan[] {
    return rows.map((row) => PrismaTaskPlanMapper.toDomain(row));
  }
}

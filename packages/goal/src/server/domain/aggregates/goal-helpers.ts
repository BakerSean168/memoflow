import type { GoalEventMap } from '@memoflow/goal-contracts';
import { GoalDeletedError, GoalArchivedError } from '../value-objects';
import type { GoalController } from './goal-state';

export function ensureNotDeleted(goal: GoalController): void {
  if (goal._props.deletedAt !== null) {
    throw new GoalDeletedError();
  }
}

export function ensureNotArchived(goal: GoalController): void {
  if (goal._props.archivedAt !== null) {
    throw new GoalArchivedError(goal.id);
  }
}

export function ensureModifiable(goal: GoalController): void {
  ensureNotDeleted(goal);
  ensureNotArchived(goal);
}

export function emitGoalUpdated(goal: GoalController, changes: string[]): void {
  goal.addDomainEvent<GoalEventMap['goal:updated']>('goal:updated', {
    identityId: goal._props.identityId,
    goal: goal.toServerDTO(true),
    changes,
  });
}

export function emitGoalArchived(goal: GoalController, archivedAt: number): void {
  goal.addDomainEvent<GoalEventMap['goal:archived']>('goal:archived', {
    identityId: goal._props.identityId,
    goal: goal.toServerDTO(true),
    archivedAt,
  });
}


/**
 * ✅ 更新基本信息
 *
 * 【DDD 设计】
 * 聚合根自己保护自己的不变量：
 * - 不允许修改已删除的目标
 * - 不允许修改已归档的目标
 * - 验证名称有效性
 *
 * @throws {GoalDeletedError} 当目标已删除时
 * @throws {GoalArchivedError} 当目标已归档时
 * @throws {GoalNameRequiredError} 当名称为空时
 * @throws {GoalNameTooLongError} 当名称超过80字符时
 */

import type {
  GoalEventMap,
  GoalReminderConfigDTO,
  GoalTimeframe,
  ReminderTrigger,
  ReminderTriggerType,
} from '@memoflow/goal-contracts';
import { GoalReminderConfig } from '../value-objects';
import type { GoalController } from './goal-state';
import { ensureModifiable, emitGoalUpdated } from './goal-helpers';
import {
  validateDescription,
  validatePlanningWindow,
  validateReminderWindow,
  validateSummary,
  validateTitle,
  sameTimeframe,
} from './goal-validators';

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
export function updateBasicInfo(
  goal: GoalController,
  params: {
    name?: string;
    summary?: string | null;
    description?: string | null;
  },
): void {
  ensureModifiable(goal);
  let hasChanges = false;
  if (params.name !== undefined && params.name !== goal._props.name) {
    validateTitle(params.name);
    goal._props.name = params.name.trim();
    hasChanges = true;
  }
  if (params.summary !== undefined) {
    const summary = params.summary?.trim() || null;
    validateSummary(summary);
    if (summary !== goal._props.summary) {
      goal._props.summary = summary;
      hasChanges = true;
    }
  }
  if (params.description !== undefined) {
    const description = params.description?.trim() || null;
    validateDescription(description);
    if (description !== goal._props.description) {
      goal._props.description = description;
      hasChanges = true;
    }
  }
  if (hasChanges) {
    goal._props.updatedAt = Date.now();
    emitGoalUpdated(goal, Object.keys(params));
  }
}

export function updatePlanningTime(
  goal: GoalController,
  params: {
    start?: GoalTimeframe | null;
    target?: GoalTimeframe | null;
  },
): void {
  ensureModifiable(goal);
  const nextStart = params.start !== undefined ? params.start : goal._props.start;
  const nextTarget = params.target !== undefined ? params.target : goal._props.target;
  validatePlanningWindow(nextStart, nextTarget);
  validateReminderWindow(nextStart, nextTarget, goal._props.reminderConfig?.toDTO() ?? null);
  const startUnchanged = sameTimeframe(nextStart, goal._props.start);
  const targetUnchanged = sameTimeframe(nextTarget, goal._props.target);
  if (startUnchanged && targetUnchanged) return;

  const changes: string[] = [];
  if (params.start !== undefined && !startUnchanged) {
    goal._props.start = params.start;
    changes.push('start');
  }
  if (params.target !== undefined && !targetUnchanged) {
    goal._props.target = params.target;
    changes.push('target');
  }
  if (changes.length === 0) return;

  goal._props.updatedAt = Date.now();
  emitGoalUpdated(goal, changes);
  goal.addDomainEvent<GoalEventMap['goal:schedule-time-changed']>('goal:schedule-time-changed', {
    identityId: goal._props.identityId,
    goal: goal.toServerDTO(true),
    changes,
  });
}

/**
 * ✅ 更新排序
 */
export function updateSortOrder(goal: GoalController, sortOrder: number): void {
  goal._props.sortOrder = sortOrder;
  goal._props.updatedAt = Date.now();
}

/**
 * ✅ 更新提醒配置
 */
export function updateReminderConfig(
  goal: GoalController,
  config: GoalReminderConfigDTO | null,
): void {
  validateReminderWindow(goal._props.start, goal._props.target, config);
  goal._props.reminderConfig = config ? GoalReminderConfig.create(config) : null;
  goal._props.updatedAt = Date.now();
  goal.addDomainEvent<GoalEventMap['goal:reminder-config-changed']>(
    'goal:reminder-config-changed',
    {
      identityId: goal._props.identityId,
      goal: goal.toServerDTO(true),
      changes: ['reminderConfig'],
    },
  );
}

/**
 * ✅ 启用提醒
 */
export function enableReminder(goal: GoalController): void {
  if (goal._props.reminderConfig) {
    goal._props.reminderConfig = goal._props.reminderConfig.setEnabled(true);
    goal._props.updatedAt = Date.now();
    goal.addDomainEvent<GoalEventMap['goal:reminder-config-changed']>(
      'goal:reminder-config-changed',
      {
        identityId: goal._props.identityId,
        goal: goal.toServerDTO(true),
        changes: ['reminderConfig', 'enabled'],
      },
    );
  }
}

/**
 * ✅ 禁用提醒
 */
export function disableReminder(goal: GoalController): void {
  if (goal._props.reminderConfig) {
    goal._props.reminderConfig = goal._props.reminderConfig.setEnabled(false);
    goal._props.updatedAt = Date.now();
    goal.addDomainEvent<GoalEventMap['goal:reminder-config-changed']>(
      'goal:reminder-config-changed',
      {
        identityId: goal._props.identityId,
        goal: goal.toServerDTO(true),
        changes: ['reminderConfig', 'enabled'],
      },
    );
  }
}

/**
 * ✅ 添加提醒触发器
 */
export function addReminderTrigger(goal: GoalController, trigger: ReminderTrigger): void {
  if (!goal._props.reminderConfig) {
    throw new Error('Reminder config not initialized');
  }
  goal._props.reminderConfig = goal._props.reminderConfig.addTrigger(trigger);
  goal._props.updatedAt = Date.now();
  goal.addDomainEvent<GoalEventMap['goal:reminder-config-changed']>(
    'goal:reminder-config-changed',
    {
      identityId: goal._props.identityId,
      goal: goal.toServerDTO(true),
      changes: ['reminderConfig', 'triggers'],
    },
  );
}

/**
 * ✅ 移除提醒触发器
 */
export function removeReminderTrigger(
  goal: GoalController,
  type: ReminderTriggerType,
  value: number,
): void {
  if (!goal._props.reminderConfig) {
    throw new Error('Reminder config not initialized');
  }
  goal._props.reminderConfig = goal._props.reminderConfig.removeTrigger(type, value);
  goal._props.updatedAt = Date.now();
  goal.addDomainEvent<GoalEventMap['goal:reminder-config-changed']>(
    'goal:reminder-config-changed',
    {
      identityId: goal._props.identityId,
      goal: goal.toServerDTO(true),
      changes: ['reminderConfig', 'triggers'],
    },
  );
}

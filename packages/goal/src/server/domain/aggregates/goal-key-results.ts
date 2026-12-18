import type { GoalEventMap, GoalTimeframe, KeyResultServerDTO } from '@memoflow/goal-contracts';
import { KeyResult } from '../entities/key-result';
import { KeyResultId, KeyResultProgress, GoalKeyResultNotFoundError } from '../value-objects';
import type { GoalController } from './goal-state';
import { ensureModifiable, ensureNotDeleted } from './goal-helpers';
import { validateKeyResultWeight } from './goal-validators';

/**
 * 🏭 创建并添加关键结果
 *
 * 【DDD 设计】
 * 这是一个便捷方法，结合了创建和添加操作。
 * 聚合根自己验证权重范围和总和约束。
 *
 * @throws {GoalDeletedError} 当目标已删除时
 * @throws {GoalArchivedError} 当目标已归档时
 * @throws {KeyResultWeightInvalidError} 当权重不在1-5之间时
 */
export function createAndAddKeyResult(
  goal: GoalController,
  params: {
    id?: KeyResultId;
    title: string;
    description?: string | null;
    aggregationMethod?: KeyResultServerDTO['progress']['aggregationMethod'];
    initialValue?: number;
    currentValue?: number;
    trackingBaseValue?: number;
    targetValue: number;
    target?: GoalTimeframe | null;
    unit?: string | null;
    weight?: number;
  },
): KeyResult {
  ensureModifiable(goal);
  const weight = params.weight ?? 3;
  validateKeyResultWeight(weight);
  const initialValue = params.initialValue ?? 0;
  const currentValue = params.currentValue ?? initialValue;
  const keyResult = KeyResult.create({
    id: params.id,
    title: params.title,
    description: params.description ?? undefined,
    progress: {
      initialValue,
      currentValue,
      targetValue: params.targetValue,
      trackingBaseValue: params.trackingBaseValue ?? currentValue,
      aggregationMethod: params.aggregationMethod ?? 'Sum',
      unit: params.unit?.trim() || null,
    },
    target: params.target ?? null,
    weight,
    sortOrder: goal._props.keyResults.length,
  });

  goal._props.keyResults.push(keyResult);
  goal._props.updatedAt = Date.now();
  goal.addDomainEvent<GoalEventMap['goal:key-result-added']>('goal:key-result-added', {
    identityId: goal._props.identityId,
    goal: goal.toServerDTO(true),
    keyResult: keyResult.toServerDTO(),
  });
  return keyResult;
}

/**
 * ✅ 更新关键结果属性（标题、描述等）
 * @throws {GoalDeletedError} 当目标已删除时
 * @throws {GoalKeyResultNotFoundError} 当关键结果不存在时
 */
export function updateKeyResult(
  goal: GoalController,
  keyResultId: string,
  updates: {
    title?: string;
    description?: string | null;
    weight?: number;
    initialValue?: number;
    targetValue?: number;
    target?: GoalTimeframe | null;
    unit?: string | null;
    aggregationMethod?: KeyResultServerDTO['progress']['aggregationMethod'];
  },
  historyValues?: readonly number[],
): void {
  ensureModifiable(goal);
  const keyResult = goal._props.keyResults.find((kr) => kr.id === keyResultId);
  if (!keyResult) throw new GoalKeyResultNotFoundError(keyResultId);

  // Definition edits never assign an absolute progress value. An empty history is
  // meaningful (use the tracking base); an omitted history on a method change is not.
  let currentValue: number | undefined;
  if (
    updates.aggregationMethod !== undefined &&
    updates.aggregationMethod !== keyResult.progress.aggregationMethod
  ) {
    if (!historyValues) throw new Error('Changing KR aggregation requires record history');
    currentValue = KeyResultProgress.fromDTO({
      ...keyResult.progress,
      aggregationMethod: updates.aggregationMethod,
      initialValue: updates.initialValue ?? keyResult.progress.initialValue,
      targetValue: updates.targetValue ?? keyResult.progress.targetValue,
    }).recalculateFromHistory(historyValues).currentValue;
  }
  const previousValue = currentValue === undefined ? null : keyResult.progress.currentValue;
  const changeKeys = Object.keys(updates);
  if (currentValue !== undefined) changeKeys.push('currentValue');
  if (updates.title !== undefined) keyResult.updateTitle(updates.title);
  if (updates.description !== undefined) keyResult.updateDescription(updates.description || '');
  if (updates.weight !== undefined) {
    validateKeyResultWeight(updates.weight);
    keyResult.updateWeight(updates.weight);
  }
  const measurementPatch = {
    ...(updates.initialValue !== undefined ? { initialValue: updates.initialValue } : {}),
    ...(currentValue !== undefined ? { currentValue } : {}),
    ...(updates.targetValue !== undefined ? { targetValue: updates.targetValue } : {}),
    ...(updates.aggregationMethod !== undefined
      ? { aggregationMethod: updates.aggregationMethod }
      : {}),
  };
  if (Object.keys(measurementPatch).length > 0) keyResult.updateMeasurement(measurementPatch);
  if (updates.target !== undefined) keyResult.updateTarget(updates.target);
  if (updates.unit !== undefined) keyResult.updateUnit(updates.unit);

  goal._props.updatedAt = Date.now();
  goal.addDomainEvent<GoalEventMap['goal:key-result-updated']>('goal:key-result-updated', {
    identityId: goal._props.identityId,
    goal: goal.toServerDTO(true),
    keyResult: keyResult.toServerDTO(),
    changes: changeKeys,
    previousValue,
    newValue: currentValue ?? null,
    goalProgress: goal.calculateProgress(),
  });
}

/**
 * ✅ 重新排序关键结果
 */
export function reorderKeyResults(goal: GoalController, keyResultIds: string[]): void {
  const newOrder: KeyResult[] = [];
  for (let i = 0; i < keyResultIds.length; i++) {
    const kr = goal._props.keyResults.find((k) => k.id === keyResultIds[i]);
    if (kr) {
      kr.updateSortOrder(i);
      newOrder.push(kr);
    }
  }
  // 添加未在列表中的关键结果
  for (const kr of goal._props.keyResults) {
    if (!newOrder.includes(kr)) {
      newOrder.push(kr);
    }
  }
  goal._props.keyResults = newOrder;
  goal._props.updatedAt = Date.now();
}

/**
 * 📊 通过 ID 获取关键结果
 */
export function getKeyResult(goal: GoalController, id: string): KeyResult | null {
  return goal._props.keyResults.find((kr) => kr.id === id) || null;
}

/**
 * 📊 获取所有关键结果
 */
export function getAllKeyResults(goal: GoalController): KeyResult[] {
  return [...goal._props.keyResults];
}

/**
 * ✅ 更新关键结果进度
 * @throws {GoalDeletedError} 当目标已删除时
 * @throws {GoalKeyResultNotFoundError} 当关键结果不存在时
 */
export function updateKeyResultProgress(
  goal: GoalController,
  keyResultId: string,
  newValue: number,
  _note?: string,
): KeyResultServerDTO {
  // Guard: 确保未删除
  ensureNotDeleted(goal);

  const keyResult = goal._props.keyResults.find((kr) => kr.id === keyResultId);
  if (!keyResult) {
    throw new GoalKeyResultNotFoundError(keyResultId);
  }

  const previousValue = keyResult.progress.currentValue;
  keyResult.recalculateProgress(newValue);
  goal._props.updatedAt = Date.now();

  goal.addDomainEvent<GoalEventMap['goal:key-result-updated']>('goal:key-result-updated', {
    identityId: goal._props.identityId,
    goal: goal.toServerDTO(true),
    keyResult: keyResult.toServerDTO(),
    changes: ['currentValue', 'progress'],
    previousValue,
    newValue,
    goalProgress: goal.calculateProgress(),
  });

  return keyResult.toServerDTO();
}

/**
 * ✅ 删除关键结果
 * @throws {GoalDeletedError} 当目标已删除时
 */
export function removeKeyResult(
  goal: GoalController,
  keyResultId: KeyResultId | string,
): KeyResult | null {
  ensureModifiable(goal);

  const index = goal._props.keyResults.findIndex((kr) => kr.id === keyResultId);
  if (index !== -1) {
    const removed = goal._props.keyResults.splice(index, 1)[0];
    goal._props.updatedAt = Date.now();

    goal.addDomainEvent<GoalEventMap['goal:key-result-deleted']>('goal:key-result-deleted', {
      identityId: goal._props.identityId,
      goal: goal.toServerDTO(true),
      keyResultId: keyResultId as KeyResultId,
      keyResult: removed.toServerDTO(),
    });

    return removed;
  }
  return null;
}

/**
 * 📊 计算总进度（基于所有关键结果的加权平均）
 *
 * 公式：Progress = Σ(KR.progress × KR.weight) / Σ(KR.weight)
 *
 * @returns 目标进度百分比（0-100）
 */
export function calculateProgress(goal: GoalController): number {
  if (goal._props.keyResults.length === 0) return 0;

  // 计算总权重
  const totalWeight = goal._props.keyResults.reduce((sum, kr) => sum + kr.weight, 0);

  // 如果总权重为 0，使用简单平均
  if (totalWeight === 0) {
    const totalPercentage = goal._props.keyResults.reduce(
      (sum, kr) => sum + kr.calculatePercentage(),
      0,
    );
    return Math.round((totalPercentage / goal._props.keyResults.length) * 100) / 100;
  }

  // 加权平均计算
  const weightedSum = goal._props.keyResults.reduce(
    (sum, kr) => sum + kr.calculatePercentage() * kr.weight,
    0,
  );

  const progress = weightedSum / totalWeight;

  // 四舍五入到小数点后 2 位
  return Math.round(progress * 100) / 100;
}

/**
 * 📊 检查是否所有关键结果都已完成
 */
export function areAllKeyResultsCompleted(goal: GoalController): boolean {
  if (goal._props.keyResults.length === 0) return false;
  return goal._props.keyResults.every((kr) => kr.isCompleted());
}

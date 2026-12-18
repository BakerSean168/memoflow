import type { SnapshotTrigger } from '@memoflow/goal-contracts';
import type { IdentityId } from '@memoflow/utils/domain';
import {
  KeyResultId,
  KeyResultWeightSnapshot,
  KeyResultWeightSnapshotId,
  KeyResultNotFoundInGoalError,
} from '../value-objects';
import type { GoalController } from './goal-state';

/**
 * ✅ 记录 KR 权重变更快照
 */
export function recordWeightSnapshot(
  goal: GoalController,
  krId: string,
  oldWeight: number,
  newWeight: number,
  trigger: SnapshotTrigger,
  operatorId: string,
  reason?: string,
): void {
  // 验证 KR 存在
  const kr = goal._props.keyResults.find((k) => k.id === krId);
  if (!kr) {
    throw new KeyResultNotFoundInGoalError(krId, goal.id);
  }

  const now = Date.now();
  // 创建快照
  const snapshot = KeyResultWeightSnapshot.create({
    id: KeyResultWeightSnapshotId.of(KeyResultWeightSnapshotId.generate()),
    goalId: goal.id,
    keyResultId: krId as KeyResultId,
    identityId: goal.identityId,
    oldWeight,
    newWeight,
    weightDelta: newWeight - oldWeight,
    snapshotTime: now,
    trigger,
    reason: reason ?? null,
    operatorId: operatorId as IdentityId,
    createdAt: now,
  });

  goal._props.weightSnapshots.push(snapshot);
  goal._props.updatedAt = Date.now();
}

/**
 * 📊 获取所有权重快照
 */
export function getAllWeightSnapshots(
  goal: GoalController,
): ReadonlyArray<KeyResultWeightSnapshot> {
  return goal._props.weightSnapshots;
}

/**
 * 📊 获取特定 KR 的权重快照
 */
export function getWeightSnapshotsByKeyResult(
  goal: GoalController,
  krId: string,
): ReadonlyArray<KeyResultWeightSnapshot> {
  return goal._props.weightSnapshots.filter((snapshot) => snapshot.keyResultId === krId);
}

/**
 * GoalRecord Entity - Server Interface
 * 目标记录实体 - 服务端接口
 *
 * 并发版本和删除生命周期由 Goal 聚合根统一管理。
 */

import { z } from 'zod';

import type { TransferDate, IdentityId } from '@memoflow/shared-primitives';
import type { GoalRecordId } from '../value-objects/goal-record-id';
import type { KeyResultId } from '../value-objects/key-result-id';

export const GoalRecordAuthorship = {
  Manual: 'Manual',
  TaskAutomatic: 'TaskAutomatic',
  TaskUserMeasurement: 'TaskUserMeasurement',
} as const;

export const GoalRecordAuthorshipSchema = z.enum(GoalRecordAuthorship);
export type GoalRecordAuthorship = z.infer<typeof GoalRecordAuthorshipSchema>;

export const GoalRecordSourceType = {
  TaskOccurrence: 'TASK_INSTANCE',
  TaskPlan: 'TASK_TEMPLATE',
} as const;

export type GoalRecordSourceType = (typeof GoalRecordSourceType)[keyof typeof GoalRecordSourceType];

export interface GoalRecordSource {
  type: GoalRecordSourceType;
  id: string;
}

// ============ DTO 定义 ============

/**
 * GoalRecord Server DTO
 * 记录本次的独立值，而不是累计值
 */
export interface GoalRecordServerDTO {
  id: GoalRecordId;
  keyResultId: KeyResultId;
  identityId: IdentityId;
  /** Completion-time binding snapshot goal (ADR-128); null for legacy manual rows. */
  goalId: string | null;
  value: number; // 本次记录的值（独立值）
  note: string | null;
  authorship: GoalRecordAuthorship;
  sourceType: GoalRecordSourceType | null;
  sourceId: string | null;
  /** Causal version of the settlement source at apply time (ADR-128). */
  sourceVersion: number | null;
  /** Causal tombstone: set when the contribution was retracted (ADR-128). */
  retractedAt: TransferDate | null;
  recordedAt: TransferDate;
  createdAt: TransferDate;
  updatedAt: TransferDate;
}

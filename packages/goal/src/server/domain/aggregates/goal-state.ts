import type { Instant } from '@memoflow/shared-primitives';
import type { LabelDto } from '@memoflow/label-contracts';
import type { GoalServerDTO, GoalStatus, GoalTimeframe } from '@memoflow/goal-contracts';
import type { IdentityId } from '@memoflow/utils/domain';
import type { GoalReview } from '../entities/goal-review';
import type { KeyResult } from '../entities/key-result';
import type { GoalId } from '../value-objects';
import type { GoalReminderConfig } from '../value-objects/goal-reminder-config';
import type { KeyResultWeightSnapshot } from '../value-objects/key-result-weight-snapshot';

/**
 * Goal 内部状态接口
 * 自包含的领域状态定义，不依赖外部 DTO 接口
 */
export interface GoalState {
  id: GoalId;
  identityId: IdentityId;
  name: string;
  summary: string | null;
  description: string | null;
  status: GoalStatus;
  start: GoalTimeframe | null;
  target: GoalTimeframe | null;
  completedAt: Instant | null;
  archivedAt: Instant | null;
  sortOrder: number;
  reminderConfig: GoalReminderConfig | null;
  keyResults: KeyResult[];
  goalReviews: GoalReview[];
  weightSnapshots: KeyResultWeightSnapshot[];
  version: number;
  createdAt: Instant;
  updatedAt: Instant;
  deletedAt: Instant | null;
}

/** Internal receiver surface shared by Goal behavior functions. */
export type GoalController = {
  _props: GoalState;
  id: GoalId;
  readonly identityId: IdentityId;
  readonly _labelProjection: LabelDto[];
  calculateProgress(): number;
  toServerDTO(includeChildren?: boolean): GoalServerDTO;
  addDomainEvent<P>(eventType: string, payload: P): void;
};


/**
 * TaskPlan 仓储接口 (Server)
 * 任务模板聚合根仓储
 *
 * DDD 仓储职责：
 * - 聚合根的持久化（保存、查询、删除）
 * - 提供丰富的查询接口
 * - 是基础设施层的抽象
 */

import type { StoredTaskPauseWindow } from '../services/task-pause-window';
import type { TaskPlan } from '../aggregates';
import type { ListTaskPlanFilters, TaskPlanStatus } from '@memoflow/task-contracts';
import type { LabelClientDTO } from '@memoflow/label-contracts';

export class TaskLabelOwnershipError extends Error {
  readonly code = 'VALIDATION_ERROR' as const;

  constructor() {
    super('One or more labels do not belong to the identity.');
    this.name = 'TaskLabelOwnershipError';
  }
}

/**
 * 任务查询过滤器
 */
export interface TaskPlanPageQuery {
  status?: readonly string[];
  outcome?: Readonly<ListTaskPlanFilters['outcome']>;
  archiveState?: ListTaskPlanFilters['archiveState'];
  goalId?: string;
  keyResultId?: string;
  labelIdsAll?: readonly string[];
  limit: number;
  offset: number;
}

export interface TaskPlanPage {
  plans: TaskPlan[];
  total: number;
}

export interface TaskFilters {
  status?: string;
  goalId?: string;
  keyResultId?: string;
  dueDateFrom?: number;
  dueDateTo?: number;
  limit?: number;
  offset?: number;
}

/**
 * TaskPlan 仓储接口
 */
export interface ITaskPlanRepository {
  findPauseWindows(identityId: string, planId: string): Promise<StoredTaskPauseWindow[]>;
  savePauseWindow(identityId: string, planId: string, window: StoredTaskPauseWindow): Promise<void>;

  /**
   * 保存任务模板（创建或更新）
   */
  save(plan: TaskPlan): Promise<void>;

  /** Persist the outcome and derived lifecycle only; never advance or replace the definition. */
  saveOutcomeProjection(plan: TaskPlan): Promise<void>;

  /**
   * 发布聚合已累积的领域事件，但不写入计划行。
   *
   * 用于计划本身无业务变更、只需可靠发布事件的路径（如实例补齐：
   * 实例写入后需要 `task:occurrence-generated` 触发日程投影，但计划行不变）。
   * 与 `save()` 区分开，避免把「发布事件」伪装成一次计划写入——否则乐观锁
   * 会因版本未推进而冲突（issue #1360 发现 06）。
   */
  publishPendingEvents(plan: TaskPlan): Promise<void>;

  /**
   * 根据 ID + identity 查找任务模板（唯一授权敏感读路径）
   */
  findByIdForIdentity(identityId: string, id: string): Promise<TaskPlan | null>;

  /**
   * 根据用户 ID 查找所有任务模板
   */
  findByIdentityId(identityId: string): Promise<TaskPlan[]>;

  /** Canonical bounded Task Plan list query used by product collection surfaces. */
  findPage(identityId: string, query: TaskPlanPageQuery): Promise<TaskPlanPage>;

  /**
   * 根据状态查找任务模板
   */
  findByStatus(identityId: string, status: TaskPlanStatus): Promise<TaskPlan[]>;

  /**
   * 查找活跃的任务模板
   */
  findActiveTemplates(identityId: string): Promise<TaskPlan[]>;

  /**
   * 根据目标查找任务模板（identity-scoped）
   */
  findByGoalId(identityId: string, goalId: string): Promise<TaskPlan[]>;

  /** Shared Label AND filtering for vNext classification. */
  findByLabelIdsAll(identityId: string, labelIds: readonly string[]): Promise<TaskPlan[]>;

  /** Replace shared Label assignment inside the owning Task mutation transaction. */
  replaceLabels(
    identityId: string,
    taskPlanId: string,
    labelIds: readonly string[],
  ): Promise<LabelClientDTO[]>;

  /** Active recurring plans eligible for occurrence materialization. */
  findActiveRecurringPlansForMaterialization(): Promise<TaskPlan[]>;

  /**
   * 全量模板引用（R1-4 projection reconcile 用）。
   * 返回所有用户的 (id, identityId)，供投影 runtime 启动时全量对账；
   * 所有宿主都必须枚举其本地权威范围；API 可跨 identity，Desktop 枚举已同步到本地 profile 的行。
   */
  findAllPlanRefs(): Promise<Array<{ id: string; identityId: string }>>;

  /**
   * 硬删除任务模板（identity-scoped）
   */
  delete(identityId: string, id: string): Promise<void>;

  /**
   * 软删除任务模板
   */
  softDelete(identityId: string, id: string): Promise<void>;

  /**
   * 恢复软删除的任务模板
   */
  restore(identityId: string, id: string): Promise<void>;

  // ===== 任务类型查询 =====

  /**
   * 查找一次性任务（带过滤器）
   */
  findOneTimeTasks(identityId: string, filters?: TaskFilters): Promise<TaskPlan[]>;

  /**
   * 查找循环任务（带过滤器）
   */
  findRecurringTasks(identityId: string, filters?: TaskFilters): Promise<TaskPlan[]>;

  /** Find Task plans linked to one Key Result of one Goal (identity-scoped). */
  findByGoalAndKeyResultId(
    identityId: string,
    goalId: string,
    keyResultId: string,
  ): Promise<TaskPlan[]>;

  /**
   * 统计任务数量（按条件）
   */
  countTasks(identityId: string, filters?: TaskFilters): Promise<number>;

  /**
   * 批量保存任务
   */
  saveBatch(plans: TaskPlan[]): Promise<void>;

  /**
   * 批量删除任务
   */
  deleteBatch(identityId: string, ids: string[]): Promise<void>;
}

/**
 * Goal 聚合根实现
 * 实现 GoalServer 接口
 *
 * 【规范说明：聚合根（Aggregate Root）】
 * 聚合根是 DDD 中的核心概念，代表一个业务边界：
 * - 唯一标识：通过 UUID 区分不同的聚合实例
 * - 事务边界：所有对聚合的修改在一个事务内完成
 * - 统一性：聚合保证内部状态的一致性
 * - 生命周期：聚合有创建、修改、删除的完整生命周期
 *
 * 【Goal 职责】
 * 管理目标的完整生命周期：
 * - 目标属性管理（名称、描述、颜色、分析、动机）
 * - 关键结果管理（KR 的创建、修改、删除、排序）
 * - 进度计算（基于 KR 的加权平均）
 * - 回顾管理（定期回顾和反思）
 * - 权重快照（记录权重变更历史）
 * - 提醒配置（提醒触发器管理）
 * - 软删除支持（保留历史记录）
 *
 * 【不变量（Invariants）】
 * 这些条件必须始终保持真：
 * - completedKeyResults <= totalKeyResults
 * - 目标必须至少有一个标识符（id/identityId）
 * - 软删除后不能再修改属性（只能恢复）
 * - 目标进度在 0-100 之间
 */

import type { Instant } from '@memoflow/shared-primitives';
import type { LabelDto } from '@memoflow/label-contracts';
import { AggregateRoot, IdentityId } from '@memoflow/utils/domain';
import { GoalId } from '../value-objects';
import type {
  GoalEventMap,
  GoalReminderConfigDTO,
  GoalReviewSystemContext,
  GoalServerDTO,
  GoalTimeframe,
  KeyResultServerDTO,
  ReminderTrigger,
  ReminderTriggerType,
  SnapshotTrigger,
} from '@memoflow/goal-contracts';
import { GoalStatus } from '@memoflow/goal-contracts';
import { KeyResult } from '../entities/key-result';
import { GoalReview } from '../entities/goal-review';
import type { GoalReviewState } from '../entities/goal-review';
import {
  GoalNameRequiredError,
  GoalReminderConfig,
  KeyResultId,
  KeyResultWeightSnapshot,
} from '../value-objects';
import type { GoalController, GoalState } from './goal-state';
import {
  updateBasicInfo,
  updatePlanningTime,
  updateSortOrder,
  updateReminderConfig,
  enableReminder,
  disableReminder,
  addReminderTrigger,
  removeReminderTrigger,
} from './goal-basic';
import {
  plan,
  activate,
  abandon,
  markAsCompleted,
  archive,
  softDelete,
  canBePermanentlyDeleted,
} from './goal-lifecycle';
import {
  createAndAddKeyResult,
  updateKeyResult,
  reorderKeyResults,
  getKeyResult,
  getAllKeyResults,
  updateKeyResultProgress,
  removeKeyResult,
  calculateProgress,
  areAllKeyResultsCompleted,
} from './goal-key-results';
import {
  restoreReview,
  createAndAddReview,
  getLatestReview,
  updateReview,
  removeReview,
} from './goal-reviews';
import {
  recordWeightSnapshot,
  getAllWeightSnapshots,
  getWeightSnapshotsByKeyResult,
} from './goal-weight-snapshots';
import { toServerDTO, toClientDTO } from './goal-serialization';
import {
  validateDescription,
  validateKeyResultWeight,
  validatePlanningWindow,
  validateReminderWindow,
  validateSummary,
  validateTitle,
  sameTimeframe,
} from './goal-validators';

export type { GoalState } from './goal-state';

/**
 * Goal 聚合根
 */
export class Goal extends AggregateRoot<GoalId> {
  // ================= 1. 内部状态 (Props Pattern) =================
  /**
   * 使用单一 _props 对象存储所有内部状态
   * 注意：非 readonly，因为需要支持 mutation 方法
   */
  private _props: GoalState;
  /** Application/read projection only; labels are not Goal business state. */
  private _labelProjection: LabelDto[] = [];

  // ================= 2. 构造函数（Private） =================
  /**
   * 【规范说明】
   * 构造函数必须为 private，防止外部直接 new Goal(...)
   * 确保所有实例都通过工厂方法创建，保证业务规则验证
   */
  private constructor(params: GoalState) {
    super(params.id);

    this._props = {
      id: params.id,
      identityId: params.identityId,
      name: params.name,
      summary: params.summary ?? null,
      description: params.description ?? null,
      status: params.status,
      start: params.start ?? null,
      target: params.target ?? null,
      completedAt: params.completedAt ?? null,
      archivedAt: params.archivedAt ?? null,
      sortOrder: params.sortOrder,
      reminderConfig: params.reminderConfig ?? null,
      version: params.version ?? 1,
      createdAt: params.createdAt,
      updatedAt: params.updatedAt,
      deletedAt: params.deletedAt ?? null,
      keyResults: params.keyResults ?? [],
      goalReviews: params.goalReviews ?? [],
      weightSnapshots: params.weightSnapshots ?? [],
    };
  }

  /** Internal aggregate controller view; behavior functions operate on the same state. */
  private asController(): GoalController {
    return this as never;
  }

  // ================= 3. 公共属性 (Getters) =================
  /**
   * 【规范说明】
   * 通过 public get 暴露状态，但标记为只读
   * 确保外部只能读取，不能直接修改
   * 所有修改必须通过明确的业务方法进行
   */

  get identityId(): IdentityId {
    return this._props.identityId;
  }

  get name(): string {
    return this._props.name;
  }

  get summary(): string | null {
    return this._props.summary;
  }

  get description(): string | null {
    return this._props.description;
  }

  get status(): GoalStatus {
    return this._props.status;
  }

  get start(): GoalTimeframe | null {
    return this._props.start;
  }

  get target(): GoalTimeframe | null {
    return this._props.target;
  }

  get completedAt(): Instant | null {
    return this._props.completedAt;
  }

  get archivedAt(): Instant | null {
    return this._props.archivedAt;
  }

  get sortOrder(): number {
    return this._props.sortOrder;
  }

  get reminderConfig(): GoalReminderConfig | null {
    return this._props.reminderConfig;
  }

  get version(): number {
    return this._props.version;
  }

  public advanceVersion(): void {
    this._props.version += 1;
  }

  get createdAt(): Instant {
    return this._props.createdAt;
  }

  get updatedAt(): Instant {
    return this._props.updatedAt;
  }

  get deletedAt(): Instant | null {
    return this._props.deletedAt;
  }

  get keyResults(): KeyResult[] {
    return [...this._props.keyResults];
  }

  get goalReviews(): GoalReview[] {
    return [...this._props.goalReviews];
  }

  get weightSnapshots(): ReadonlyArray<KeyResultWeightSnapshot> {
    return this._props.weightSnapshots;
  }

  get progress(): number {
    return this.calculateProgress();
  }

  get labels(): readonly LabelDto[] {
    return [...this._labelProjection];
  }

  /** Hydrates the shared-label read projection without changing Goal business state. */
  public hydrateLabels(labels: readonly LabelDto[]): void {
    this._labelProjection = labels.map((label) => ({ ...label }));
  }

  // ================= 5. 工厂方法 (Factory Methods) =================

  /**
   * 🏭 业务工厂：创建新的目标
   *
   * 【DDD 设计】
   * 工厂方法负责所有验证，确保创建的目标始终处于有效状态。
   * 这遵循了"Tell, Don't Ask"原则 - 调用者只需告诉 Goal 要做什么，
   * Goal 自己负责验证和保护其不变量。
   *
   * 【本地优先支持】
   * - 支持通过 params.id 传入前端生成的 ID
   * - 如果不提供则自动生成
   *
   * @param params 创建参数
   * @throws {GoalNameRequiredError} 当名称为空时
   * @throws {GoalNameTooLongError} 当名称超过80字符时
   */
  public static create(params: {
    id?: GoalId;
    identityId: IdentityId;
    name: string;
    summary?: string | null;
    description?: string | null;
    start: GoalTimeframe | null;
    target: GoalTimeframe | null;
    reminderConfig: GoalReminderConfig | null;
  }): Goal {
    if (!params.identityId) {
      throw new GoalNameRequiredError();
    }
    validateTitle(params.name);
    validateSummary(params.summary ?? null);
    validateDescription(params.description ?? null);
    validatePlanningWindow(params.start, params.target);
    validateReminderWindow(params.start, params.target, params.reminderConfig?.toDTO() ?? null);

    const now = Date.now();
    const goal = new Goal({
      id: params.id ?? GoalId.generate(),
      identityId: params.identityId,
      name: params.name.trim(),
      summary: params.summary?.trim() || null,
      description: params.description?.trim() || null,
      status: GoalStatus.Planned,
      start: params.start ?? null,
      target: params.target ?? null,
      completedAt: null,
      archivedAt: null,
      sortOrder: 0,
      reminderConfig: params.reminderConfig ?? null,
      version: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      keyResults: [],
      goalReviews: [],
      weightSnapshots: [],
    });

    goal.addDomainEvent<GoalEventMap['goal:created']>('goal:created', {
      identityId: params.identityId,
      goal: goal.toServerDTO(true),
    });
    return goal;
  }

  /**
   * 🏭 恢复工厂：从领域状态恢复
   * 用于从持久化层或其他来源重建聚合根
   */
  public static load(state: GoalState): Goal {
    return new Goal(state);
  }

  // ================= 6. 业务行为 (Business Methods) =================

  public updateBasicInfo(params: {
    name?: string;
    summary?: string | null;
    description?: string | null;
  }): void {
    updateBasicInfo(this.asController(), params);
  }

  public updatePlanningTime(params: {
    start?: GoalTimeframe | null;
    target?: GoalTimeframe | null;
  }): void {
    updatePlanningTime(this.asController(), params);
  }

  public plan(): void {
    plan(this.asController());
  }

  public activate(): void {
    activate(this.asController());
  }

  public abandon(): void {
    abandon(this.asController());
  }

  public markAsCompleted(): void {
    markAsCompleted(this.asController());
  }

  public archive(): void {
    archive(this.asController());
  }

  public softDelete(): void {
    softDelete(this.asController());
  }

  public canBePermanentlyDeleted(): boolean {
    return canBePermanentlyDeleted(this.asController());
  }

  public updateSortOrder(sortOrder: number): void {
    updateSortOrder(this.asController(), sortOrder);
  }

  public updateReminderConfig(config: GoalReminderConfigDTO | null): void {
    updateReminderConfig(this.asController(), config);
  }

  public enableReminder(): void {
    enableReminder(this.asController());
  }

  public disableReminder(): void {
    disableReminder(this.asController());
  }

  public addReminderTrigger(trigger: ReminderTrigger): void {
    addReminderTrigger(this.asController(), trigger);
  }

  public removeReminderTrigger(type: ReminderTriggerType, value: number): void {
    removeReminderTrigger(this.asController(), type, value);
  }

  // ================= 4. 关键结果管理 (KeyResult Management) =================

  public createAndAddKeyResult(params: {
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
  }): KeyResult {
    return createAndAddKeyResult(this.asController(), params);
  }

  public updateKeyResult(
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
    updateKeyResult(this.asController(), keyResultId, updates, historyValues);
  }

  public reorderKeyResults(keyResultIds: string[]): void {
    reorderKeyResults(this.asController(), keyResultIds);
  }

  public getKeyResult(id: string): KeyResult | null {
    return getKeyResult(this.asController(), id);
  }

  public getAllKeyResults(): KeyResult[] {
    return getAllKeyResults(this.asController());
  }

  public updateKeyResultProgress(
    keyResultId: string,
    newValue: number,
    note?: string,
  ): KeyResultServerDTO {
    return updateKeyResultProgress(this.asController(), keyResultId, newValue, note);
  }

  public removeKeyResult(keyResultId: KeyResultId | string): KeyResult | null {
    return removeKeyResult(this.asController(), keyResultId);
  }

  public calculateProgress(): number {
    return calculateProgress(this.asController());
  }

  public areAllKeyResultsCompleted(): boolean {
    return areAllKeyResultsCompleted(this.asController());
  }

  // ================= 5. 权重快照管理 (Weight Snapshots) =================

  public recordWeightSnapshot(
    krId: string,
    oldWeight: number,
    newWeight: number,
    trigger: SnapshotTrigger,
    operatorId: string,
    reason?: string,
  ): void {
    recordWeightSnapshot(
      this.asController(),
      krId,
      oldWeight,
      newWeight,
      trigger,
      operatorId,
      reason,
    );
  }

  public getAllWeightSnapshots(): ReadonlyArray<KeyResultWeightSnapshot> {
    return getAllWeightSnapshots(this.asController());
  }

  public getWeightSnapshotsByKeyResult(krId: string): ReadonlyArray<KeyResultWeightSnapshot> {
    return getWeightSnapshotsByKeyResult(this.asController(), krId);
  }

  // ================= 6. 回顾管理 (Review Management) =================

  public restoreReview(state: GoalReviewState): GoalReview {
    return restoreReview(this.asController(), state);
  }

  public createAndAddReview(params: {
    reflection: string;
    challenges?: string | null;
    adjustments?: string | null;
    systemContext: GoalReviewSystemContext;
  }): GoalReview {
    return createAndAddReview(this.asController(), params);
  }

  public getLatestReview(): GoalReview | null {
    return getLatestReview(this.asController());
  }

  public updateReview(
    reviewId: string,
    params: { reflection?: string; challenges?: string | null; adjustments?: string | null },
  ): void {
    updateReview(this.asController(), reviewId, params);
  }

  public removeReview(reviewId: string): GoalReview | null {
    return removeReview(this.asController(), reviewId);
  }

  // ================= 8. 序列化 (Serialization) =================

  public toServerDTO(includeChildren: boolean = false): GoalServerDTO {
    return toServerDTO(this.asController(), includeChildren);
  }

  public toClientDTO(
    includeChildren: true,
  ): import('@memoflow/goal-contracts').GoalAggregateReadModel;
  public toClientDTO(includeChildren?: false): import('@memoflow/goal-contracts').GoalClientDTO;
  public toClientDTO(includeChildren: boolean): import('@memoflow/goal-contracts').GoalClientDTO;
  public toClientDTO(
    includeChildren: boolean = false,
  ): import('@memoflow/goal-contracts').GoalClientDTO {
    return toClientDTO(
      this.asController(),
      includeChildren as true,
    ) as import('@memoflow/goal-contracts').GoalClientDTO;
  }

  // ================= 10. 静态验证方法 (Static Validators) =================

  public static validateTitle(title: string): void {
    validateTitle(title);
  }

  public static validateSummary(summary: string | null): void {
    validateSummary(summary);
  }

  public static validateDescription(description: string | null): void {
    validateDescription(description);
  }

  public static validatePlanningWindow(
    start: GoalTimeframe | null | undefined,
    target: GoalTimeframe | null | undefined,
  ): void {
    validatePlanningWindow(start, target);
  }

  public static validateReminderWindow(
    start: GoalTimeframe | null | undefined,
    target: GoalTimeframe | null | undefined,
    config: GoalReminderConfigDTO | null | undefined,
  ): void {
    validateReminderWindow(start, target, config);
  }

  private static sameTimeframe(left: GoalTimeframe | null, right: GoalTimeframe | null): boolean {
    return sameTimeframe(left, right);
  }

  public static validateKeyResultWeight(weight: number): void {
    validateKeyResultWeight(weight);
  }
}

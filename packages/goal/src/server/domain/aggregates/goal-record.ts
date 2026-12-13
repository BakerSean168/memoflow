import { derivePrefixedId } from '@memoflow/utils/shared';
/**
 * GoalRecord 受 Goal 聚合管理的记录实体
 *
 * 【规范说明：聚合根（Aggregate Root）】
 * 聚合根是 DDD 中的核心概念，代表一个业务边界：
 * - 唯一标识：通过 ID 区分不同的聚合实例
 * - 事务边界：所有对聚合的修改在一个事务内完成
 * - 统一性：聚合保证内部状态的一致性
 * - 生命周期：聚合有创建、修改、删除的完整生命周期
 *
 * 【GoalRecord 职责】
 * - 记录关键成果的具体数值变更
 * - 追踪变更时间和备注原因
 * - 支持进度追踪（结合其他记录计算进度）
 *
 * 并发和删除由 Goal 聚合根统一管理；记录仅保留审计时间。
 *
 * 【不变量（Invariants）】
 * 这些条件必须始终保持真：
 * - value 是有效数字
 * - recordedAt 不能早于 createdAt（理论上）
 * - keyResultId 必须存在
 */

import { Entity } from '@memoflow/utils/domain';
import { GoalRecordId, KeyResultId } from '../../domain';
import {
  GoalRecordAuthorship,
  GoalRecordAuthorshipSchema,
  GoalRecordSourceType,
} from '@memoflow/goal-contracts';
import type {
  GoalRecordServerDTO,
  GoalRecordSource,
  GoalRecordSourceTypeValue,
} from '@memoflow/goal-contracts';
import type { IdentityId, Instant } from '@memoflow/shared-primitives';

// 内部状态接口
export interface GoalRecordState {
  id: GoalRecordId;
  keyResultId: KeyResultId;
  identityId: IdentityId;
  goalId?: string | null;
  value: number;
  note: string | null;
  authorship: GoalRecordAuthorship;
  sourceType?: GoalRecordSourceTypeValue | null;
  sourceId?: string | null;
  sourceVersion?: number | null;
  retractedAt?: Instant | null;
  recordedAt: Instant;
  createdAt: Instant;
  updatedAt: Instant;
}

/**
 * GoalRecord 聚合根
 */
export class GoalRecord extends Entity<GoalRecordId> {
  // ================= 1. 内部状态 (Props) =================
  private _props: GoalRecordState;

  // ================= 2. 构造函数 (Private) =================
  private constructor(state: GoalRecordState) {
    super(state.id);
    GoalRecord.validateProvenance(
      state.authorship,
      state.sourceType ?? null,
      state.sourceId ?? null,
    );
    this._props = {
      id: state.id,
      keyResultId: state.keyResultId,
      identityId: state.identityId,
      goalId: state.goalId ?? null,
      value: state.value,
      note: state.note ?? null,
      authorship: state.authorship,
      sourceType: state.sourceType ?? null,
      sourceId: state.sourceId ?? null,
      sourceVersion: state.sourceVersion ?? null,
      retractedAt: state.retractedAt ?? null,
      recordedAt: state.recordedAt,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
    };
  }

  // ================= 3. 公共属性 (Getters) =================
  get keyResultId(): KeyResultId {
    return this._props.keyResultId;
  }

  get identityId(): IdentityId {
    return this._props.identityId;
  }

  get value(): number {
    return this._props.value;
  }

  get note(): string | null {
    return this._props.note;
  }

  get authorship(): GoalRecordAuthorship {
    return this._props.authorship;
  }

  get canUserCorrect(): boolean {
    return this.authorship !== GoalRecordAuthorship.TaskAutomatic;
  }

  get canUserDelete(): boolean {
    return this.authorship === GoalRecordAuthorship.Manual;
  }

  public static validateProvenance(
    authorship: GoalRecordAuthorship,
    sourceType: GoalRecordSourceTypeValue | null,
    sourceId: string | null,
  ): void {
    GoalRecordAuthorshipSchema.parse(authorship);
    if ((sourceType === null) !== (sourceId === null)) {
      throw new Error('Goal record source type and ID are required together');
    }
    if (
      sourceType !== null &&
      (!Object.values(GoalRecordSourceType).includes(sourceType) || !sourceId?.trim())
    ) {
      throw new Error('Goal record source is invalid');
    }
    if (authorship === GoalRecordAuthorship.Manual && sourceType !== null) {
      throw new Error('Manual Goal records cannot have a source');
    }
    if (authorship !== GoalRecordAuthorship.Manual && sourceType === null) {
      throw new Error('Task Goal records require a source');
    }
    if (
      authorship === GoalRecordAuthorship.TaskUserMeasurement &&
      sourceType !== GoalRecordSourceType.TaskOccurrence
    ) {
      throw new Error('Task user measurements require a Task occurrence source');
    }
  }

  get sourceType(): GoalRecordSourceTypeValue | null {
    return this._props.sourceType ?? null;
  }

  get sourceId(): string | null {
    return this._props.sourceId ?? null;
  }

  get goalId(): string | null {
    return this._props.goalId ?? null;
  }

  get sourceVersion(): number | null {
    return this._props.sourceVersion ?? null;
  }

  get retractedAt(): Instant | null {
    return this._props.retractedAt ?? null;
  }

  get isRetracted(): boolean {
    return this._props.retractedAt != null;
  }

  /** Deterministic contribution fact id for a settlement source (ADR-128). */
  public static contributionId(
    identityId: string,
    sourceType: GoalRecordSourceTypeValue,
    sourceId: string,
  ): GoalRecordId {
    return GoalRecordId.of(
      derivePrefixedId('IGoalRecordId', [identityId, sourceType, sourceId.trim()]),
    );
  }

  /** Deterministic retraction marker id for a settlement source (ADR-128). */
  public static retractionId(
    identityId: string,
    sourceType: GoalRecordSourceTypeValue,
    sourceId: string,
  ): string {
    return derivePrefixedId('IGoalContributionRetractionId', [
      identityId,
      sourceType,
      sourceId.trim(),
    ]);
  }

  /**
   * Applies a causal retraction. A retraction whose sourceVersion is not
   * newer than the applied fact is stale and must not retract it.
   */
  public retract(sourceVersion: number, retractedAt: Instant): boolean {
    if (this._props.sourceVersion != null && sourceVersion < this._props.sourceVersion) {
      return false;
    }
    this._props.retractedAt = retractedAt;
    this._props.sourceVersion = Math.max(this._props.sourceVersion ?? 0, sourceVersion);
    this._props.updatedAt = Date.now();
    return true;
  }

  /** Records a newer causal version for the same active fact. */
  public touchSourceVersion(sourceVersion: number): void {
    if (this._props.sourceVersion == null || sourceVersion > this._props.sourceVersion) {
      this._props.sourceVersion = sourceVersion;
      this._props.updatedAt = Date.now();
    }
  }

  /** Re-activates a retracted contribution after a newer completion. */
  public reactivate(params: {
    goalId: string;
    keyResultId: KeyResultId;
    value: number;
    note?: string | null;
    authorship: GoalRecordAuthorship;
    sourceVersion: number;
    recordedAt: Instant;
  }): void {
    this._props.goalId = params.goalId;
    this._props.keyResultId = params.keyResultId;
    this._props.value = params.value;
    this._props.note = params.note?.trim() || null;
    this._props.authorship = params.authorship;
    this._props.sourceVersion = params.sourceVersion;
    this._props.retractedAt = null;
    this._props.recordedAt = params.recordedAt;
    this._props.updatedAt = Date.now();
  }

  get recordedAt(): Instant {
    const v = this._props.recordedAt;
    return v as Instant;
  }

  get createdAt(): Instant {
    const v = this._props.createdAt;
    return v as Instant;
  }

  get updatedAt(): Instant {
    const v = this._props.updatedAt;
    return v as Instant;
  }

  // ================= 4. 工厂方法 (Factories) =================

  /**
   * 🏭 业务工厂：创建新的目标记录
   * @param params.id 可选，支持前端生成 ID
   */
  public static create(params: {
    id?: GoalRecordId;
    keyResultId: KeyResultId;
    identityId: IdentityId;
    goalId?: string;
    value: number;
    note?: string;
    source?: GoalRecordSource;
    authorship?: GoalRecordAuthorship;
    sourceVersion?: number;
    recordedAt?: Instant;
  }): GoalRecord {
    // 验证
    if (!params.keyResultId) {
      throw new Error('KeyResult ID is required');
    }
    if (!Number.isFinite(params.value)) {
      throw new Error('Value must be a finite number');
    }
    GoalRecord.validateProvenance(
      params.authorship ?? GoalRecordAuthorship.Manual,
      params.source?.type ?? null,
      params.source?.id ?? null,
    );

    const now = Date.now();
    const id =
      params.id ??
      (params.source
        ? GoalRecordId.of(
            derivePrefixedId('IGoalRecordId', [
              params.identityId,
              params.source.type,
              params.source.id.trim(),
            ]),
          )
        : GoalRecordId.generate());

    return new GoalRecord({
      id,
      keyResultId: params.keyResultId,
      identityId: params.identityId,
      goalId: params.goalId ?? null,
      value: params.value,
      authorship: params.authorship ?? GoalRecordAuthorship.Manual,
      note: params.note?.trim() || null,
      sourceType: params.source?.type ?? null,
      sourceId: params.source?.id.trim() ?? null,
      sourceVersion: params.sourceVersion ?? null,
      retractedAt: null,
      recordedAt: params.recordedAt != null ? Number(params.recordedAt) : now,
      createdAt: now,
      updatedAt: now,
    });
  }

  /**
   * 🏭 恢复工厂：从状态恢复
   */
  public static load(state: GoalRecordState): GoalRecord {
    return new GoalRecord(state);
  }

  // ================= 5. 业务行为 (Business Actions) =================

  /**
   * ✅ 更新备注
   */
  public updateValue(value: number): void {
    if (!this.canUserCorrect) throw new Error('Automatic Task Goal records cannot be corrected');
    if (!Number.isFinite(value)) throw new Error('Value must be a finite number');
    this._props.value = value;
    this._props.updatedAt = Date.now();
  }

  public updateNote(note?: string | null): void {
    if (!this.canUserCorrect) throw new Error('Automatic Task Goal records cannot be corrected');
    this._props.note = note?.trim() || null;
    this._props.updatedAt = Date.now();
  }

  // ================= 6. 序列化 (Serialization) =================

  /**
   * 转换为 Server DTO
   */
  public toServerDTO(): GoalRecordServerDTO {
    return {
      id: this.id,
      keyResultId: this._props.keyResultId,
      identityId: this._props.identityId,
      goalId: this._props.goalId ?? null,
      value: this._props.value,
      note: this._props.note,
      authorship: this.authorship,
      sourceType: this._props.sourceType ?? null,
      sourceId: this._props.sourceId ?? null,
      sourceVersion: this._props.sourceVersion ?? null,
      retractedAt: this._props.retractedAt ?? null,
      recordedAt: this._props.recordedAt,
      createdAt: this._props.createdAt,
      updatedAt: this._props.updatedAt,
    };
  }

  /**
   * 转换为 Client DTO
   */
  public toClientDTO(
    goalId: string,
    valueAfter: number = this._props.value,
  ): import('@memoflow/goal-contracts').GoalRecordClientDTO {
    return {
      id: this.id,
      keyResultId: this._props.keyResultId,
      goalId: goalId as import('@memoflow/goal-contracts').GoalRecordClientDTO['goalId'],
      value: this._props.value,
      valueAfter,
      comment: this._props.note,
      authorship: this.authorship,
      source:
        this.sourceType && this.sourceId ? { type: this.sourceType, id: this.sourceId } : null,
      recordedAt: this.recordedAt,
      createdAt: this._props.createdAt,
      updatedAt: this._props.updatedAt,
    };
  }
}

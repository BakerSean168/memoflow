import {
  TASK_PAUSE_ACTION,
  parseTaskPauseWindow,
  type StoredTaskPauseWindow,
} from '../../../domain/services/task-pause-window';
/**
 * TaskPlanPrismaRepository - Prisma Implementation of ITaskPlanRepository
 * 任务模板仓储 - Prisma 实现
 *
 * 聚合根：TaskPlan
 *
 * Extends AggregateRepositoryBase to automatically publish domain events after persistence.
 */

import type { Prisma, PrismaClient, TaskPlan as PrismaTaskPlan } from '@memoflow/database';
import { TaskPlan } from '../../../domain/aggregates/task-plan';
import {
  TaskLabelOwnershipError,
  type ITaskPlanRepository,
  type TaskFilters,
  type TaskPlanPageQuery,
} from '../../../domain/repositories/i-task-plan-repository';
import type { TaskPlanStatus } from '@memoflow/task-contracts';
import { LabelColorSchema, type LabelClientDTO } from '@memoflow/label-contracts';
import {
  AggregateRepositoryBase,
  createEventBusAdapter,
  publishAggregateEvents,
  type IEventBus,
} from '@memoflow/patterns';
import { eventBus } from '@memoflow/utils/domain';
import { PrismaTaskPlanMapper } from './mappers/prisma-task-plan-mapper';
import { OptimisticConcurrencyError } from '../../../domain/errors/optimistic-concurrency.error';

const eventBusAdapter = createEventBusAdapter(eventBus);

interface TaskPlanDb {
  taskPlan: PrismaClient['taskPlan'];
  taskPlanHistory: PrismaClient['taskPlanHistory'];
  taskLabel: PrismaClient['taskLabel'];
  label: PrismaClient['label'];
}

export class TaskPlanPrismaRepository
  extends AggregateRepositoryBase<TaskPlan>
  implements ITaskPlanRepository
{
  private readonly db: TaskPlanDb;

  constructor(prisma: PrismaClient, eventBus?: IEventBus);
  constructor(prisma: TaskPlanDb, eventBus?: IEventBus);
  constructor(prisma: TaskPlanDb | PrismaClient, eventBus: IEventBus = eventBusAdapter) {
    super(eventBus);
    this.db = prisma;
  }

  /**
   * Prisma record -> TaskPlan 聚合根
   */
  private mapToEntity(data: PrismaTaskPlan): TaskPlan {
    return PrismaTaskPlanMapper.toDomain(data);
  }

  async findPauseWindows(identityId: string, planId: string): Promise<StoredTaskPauseWindow[]> {
    const rows = await this.db.taskPlanHistory.findMany({
      where: { identityId, planId, action: TASK_PAUSE_ACTION },
      select: { id: true, changes: true },
    });
    return rows.map((row) => ({ id: row.id, ...parseTaskPauseWindow(row.changes) }));
  }
  async savePauseWindow(
    identityId: string,
    planId: string,
    { id, from, resume }: StoredTaskPauseWindow,
  ): Promise<void> {
    const changes = JSON.stringify({ from, resume });
    const key = { id, planId, identityId, action: TASK_PAUSE_ACTION };
    if (resume === null) await this.db.taskPlanHistory.create({ data: { ...key, changes } });
    else await this.db.taskPlanHistory.update({ where: key, data: { changes } });
  }

  private static labelDto(row: {
    id: string;
    name: string;
    color: string | null;
    createdAt: Date;
    updatedAt: Date;
  }): LabelClientDTO {
    return {
      id: row.id,
      name: row.name,
      color: row.color == null ? null : LabelColorSchema.parse(row.color),
      createdAt: row.createdAt.getTime(),
      updatedAt: row.updatedAt.getTime(),
    };
  }

  private async loadLabelMap(
    identityId: string,
    taskPlanIds: readonly string[],
  ): Promise<Map<string, LabelClientDTO[]>> {
    const ids = [...new Set(taskPlanIds)];
    const result = new Map(ids.map((id) => [id, [] as LabelClientDTO[]]));
    if (ids.length === 0) return result;

    const links = await this.db.taskLabel.findMany({
      where: { identityId, taskPlanId: { in: ids } },
      include: { label: true },
      orderBy: [{ taskPlanId: 'asc' }, { label: { name: 'asc' } }],
    });
    for (const { taskPlanId, label } of links) {
      result.get(taskPlanId)?.push(TaskPlanPrismaRepository.labelDto(label));
    }
    return result;
  }

  private async hydrateTemplates(identityId: string, plans: TaskPlan[]): Promise<TaskPlan[]> {
    const labelMap = await this.loadLabelMap(
      identityId,
      plans.map((plan) => String(plan.id)),
    );
    for (const plan of plans) {
      plan.hydrateLabels(labelMap.get(String(plan.id)) ?? []);
    }
    return plans;
  }

  private async hydrateTemplate(
    identityId: string,
    plan: TaskPlan | null,
  ): Promise<TaskPlan | null> {
    if (!plan) return null;
    await this.hydrateTemplates(identityId, [plan]);
    return plan;
  }

  /**
   * TaskPlan 聚合根 -> Prisma write data
   */
  private toWriteData(plan: TaskPlan) {
    return PrismaTaskPlanMapper.toPersistence(plan);
  }

  /**
   * Protected persistence method - called by base class before event publishing
   *
   * R2-5a：乐观锁——已存在模板必须匹配 `version: plan.version - 1`，
   * 否则并发修改抛 OptimisticConcurrencyError；仅初始版本可创建。
   */
  protected async persist(plan: TaskPlan): Promise<void> {
    const data = this.toWriteData(plan);

    const updated = await this.db.taskPlan.updateMany({
      where: {
        id: plan.id,
        identityId: data.identityId,
        version: plan.version - 1,
        deletedAt: null,
        // A concurrent completion changes the outcome without editing the definition.
        outcome: data.outcome === 'Abandoned' ? { in: ['Open', 'Abandoned'] } : data.outcome,
      },
      data,
    });

    if (updated.count === 0) {
      const existing = await this.db.taskPlan.findUnique({
        where: { id: plan.id },
        select: { id: true, version: true },
      });
      if (existing || plan.version !== 1) {
        throw new OptimisticConcurrencyError(
          'TaskPlan',
          String(plan.id),
          plan.version - 1,
          existing?.version ?? 0,
        );
      }
      await this.db.taskPlan.create({
        data: {
          id: plan.id,
          ...data,
          createdAt: new Date(plan.createdAt),
        },
      });
    }
  }

  async saveOutcomeProjection(plan: TaskPlan): Promise<void> {
    const { identityId, outcome, status, closedAt, abandonedReason } = this.toWriteData(plan);
    // ADR-128: the evaluator did not edit the definition. Guard its observed
    // version, rather than asking the ordinary save path for version - 1.
    const updated = await this.db.taskPlan.updateMany({
      where: { id: plan.id, identityId, version: plan.version, deletedAt: null },
      data: { outcome, status, closedAt, abandonedReason },
    });
    if (updated.count !== 1) {
      const current = await this.db.taskPlan.findFirst({
        where: { id: plan.id, identityId, deletedAt: null },
        select: { version: true },
      });
      throw new OptimisticConcurrencyError(
        'TaskPlan',
        String(plan.id),
        plan.version,
        current?.version ?? 0,
      );
    }
    await this.publishPendingEvents(plan);
  }

  /**
   * 只发布计划聚合累积的领域事件，不写入计划行。
   *
   * 走与 `save()` 相同的事件边界（事务内为 buffered event bus，提交后投递；
   * 否则直接投递），从而让实例补齐可以「写实例 + 发事件」而不重写未变更的计划行。
   */
  async publishPendingEvents(plan: TaskPlan): Promise<void> {
    await publishAggregateEvents(plan, {
      eventBus: this.eventBus,
      outboxWriter: this.outboxWriter,
    });
  }

  async findByIdForIdentity(identityId: string, id: string): Promise<TaskPlan | null> {
    const data = await this.db.taskPlan.findFirst({
      where: { id, identityId },
    });
    return this.hydrateTemplate(identityId, data ? this.mapToEntity(data) : null);
  }

  async findByIdentityId(identityId: string): Promise<TaskPlan[]> {
    const data = await this.db.taskPlan.findMany({
      where: { identityId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return this.hydrateTemplates(
      identityId,
      data.map((record: PrismaTaskPlan) => this.mapToEntity(record)),
    );
  }

  async findPage(
    identityId: string,
    query: TaskPlanPageQuery,
  ): Promise<{ plans: TaskPlan[]; total: number }> {
    const requiredLabelIds = [...new Set(query.labelIdsAll ?? [])];
    const where: Prisma.TaskPlanWhereInput = {
      identityId,
      deletedAt: null,
      ...(query.status?.length ? { status: { in: [...query.status] } } : {}),
      ...(query.outcome?.length ? { outcome: { in: [...query.outcome] } } : {}),
      ...(query.archiveState === 'active' ? { archivedAt: null } : {}),
      ...(query.archiveState === 'archived' ? { archivedAt: { not: null } } : {}),
      ...(query.goalId ? { goalId: query.goalId } : {}),
      ...(query.keyResultId ? { keyResultId: query.keyResultId } : {}),
      ...(requiredLabelIds.length
        ? {
            AND: requiredLabelIds.map((labelId) => ({
              labelLinks: { some: { identityId, labelId } },
            })),
          }
        : {}),
    };
    const [total, rows] = await Promise.all([
      this.db.taskPlan.count({ where }),
      this.db.taskPlan.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: query.offset,
        take: query.limit,
      }),
    ]);
    return {
      plans: await this.hydrateTemplates(
        identityId,
        rows.map((record: PrismaTaskPlan) => this.mapToEntity(record)),
      ),
      total,
    };
  }

  async findByStatus(identityId: string, status: TaskPlanStatus): Promise<TaskPlan[]> {
    const data = await this.db.taskPlan.findMany({
      where: { identityId, status, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return this.hydrateTemplates(
      identityId,
      data.map((record: PrismaTaskPlan) => this.mapToEntity(record)),
    );
  }

  async findActiveTemplates(identityId: string): Promise<TaskPlan[]> {
    const data = await this.db.taskPlan.findMany({
      where: {
        identityId,
        status: 'Active',
        deletedAt: null,
      },
      orderBy: { createdAt: 'desc' },
    });
    return this.hydrateTemplates(
      identityId,
      data.map((record: PrismaTaskPlan) => this.mapToEntity(record)),
    );
  }

  async findByGoalId(identityId: string, goalId: string): Promise<TaskPlan[]> {
    const data = await this.db.taskPlan.findMany({
      where: {
        identityId,
        goalId,
        deletedAt: null,
      },
      orderBy: { createdAt: 'desc' },
    });
    return this.hydrateTemplates(
      identityId,
      data.map((record: PrismaTaskPlan) => this.mapToEntity(record)),
    );
  }

  async findByLabelIdsAll(identityId: string, labelIds: readonly string[]): Promise<TaskPlan[]> {
    const requiredLabelIds = [...new Set(labelIds)];
    if (requiredLabelIds.length === 0) return this.findByIdentityId(identityId);

    const links = await this.db.taskLabel.findMany({
      where: { identityId, labelId: { in: requiredLabelIds } },
      select: { taskPlanId: true, labelId: true },
    });
    const found = new Map<string, Set<string>>();
    for (const link of links) {
      const set = found.get(link.taskPlanId) ?? new Set<string>();
      set.add(link.labelId);
      found.set(link.taskPlanId, set);
    }
    const matchingIds = [...found.entries()]
      .filter(([, labels]) => requiredLabelIds.every((labelId) => labels.has(labelId)))
      .map(([taskPlanId]) => taskPlanId);
    if (matchingIds.length === 0) return [];

    const rows = await this.db.taskPlan.findMany({
      where: { identityId, id: { in: matchingIds }, deletedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return this.hydrateTemplates(
      identityId,
      rows.map((record: PrismaTaskPlan) => this.mapToEntity(record)),
    );
  }

  async replaceLabels(
    identityId: string,
    taskPlanId: string,
    labelIds: readonly string[],
  ): Promise<LabelClientDTO[]> {
    const owner = await this.db.taskPlan.findFirst({
      where: { id: taskPlanId, identityId },
      select: { id: true },
    });
    if (!owner) throw new Error('Task plan not found.');

    const uniqueIds = [...new Set(labelIds)];
    if (uniqueIds.length > 0) {
      const count = await this.db.label.count({
        where: { identityId, id: { in: uniqueIds } },
      });
      if (count !== uniqueIds.length) throw new TaskLabelOwnershipError();
    }

    await this.db.taskLabel.deleteMany({ where: { identityId, taskPlanId } });
    if (uniqueIds.length > 0) {
      await this.db.taskLabel.createMany({
        data: uniqueIds.map((labelId) => ({ identityId, taskPlanId, labelId })),
      });
    }
    return (await this.loadLabelMap(identityId, [taskPlanId])).get(taskPlanId) ?? [];
  }

  async findAllPlanRefs(): Promise<Array<{ id: string; identityId: string }>> {
    const rows = await this.db.taskPlan.findMany({
      select: { id: true, identityId: true },
    });
    return rows.map((row) => ({ id: row.id, identityId: row.identityId }));
  }

  async findActiveRecurringPlansForMaterialization(): Promise<TaskPlan[]> {
    const data = await this.db.taskPlan.findMany({
      where: {
        schedule: { path: ['kind'], equals: 'Recurring' },
        status: 'Active',
        deletedAt: null,
      },
    });
    return data.map((record: PrismaTaskPlan) => this.mapToEntity(record));
  }

  async delete(identityId: string, id: string): Promise<void> {
    const deleted = await this.db.taskPlan.deleteMany({
      where: { id, identityId },
    });
    if (deleted.count !== 1) {
      throw new Error('Task plan not found for the current identity.');
    }
  }

  async softDelete(identityId: string, id: string): Promise<void> {
    const result = await this.db.taskPlan.updateMany({
      where: { id, identityId },
      data: { deletedAt: new Date() },
    });
    if (result.count !== 1) {
      throw new Error('Task plan not found for the current identity.');
    }
  }

  async restore(identityId: string, id: string): Promise<void> {
    const result = await this.db.taskPlan.updateMany({
      where: { id, identityId },
      data: { deletedAt: null },
    });
    if (result.count !== 1) {
      throw new Error('Task plan not found for the current identity.');
    }
  }

  async findOneTimeTasks(identityId: string, filters?: TaskFilters): Promise<TaskPlan[]> {
    const data = await this.db.taskPlan.findMany({
      where: {
        identityId,
        schedule: { path: ['kind'], equals: 'OneTime' },
        deletedAt: null,
        ...(filters?.status ? { status: filters.status } : {}),
      },
      take: filters?.limit,
      skip: filters?.offset,
      orderBy: { createdAt: 'desc' },
    });
    return this.hydrateTemplates(
      identityId,
      data.map((record: PrismaTaskPlan) => this.mapToEntity(record)),
    );
  }

  async findRecurringTasks(identityId: string, filters?: TaskFilters): Promise<TaskPlan[]> {
    const data = await this.db.taskPlan.findMany({
      where: {
        identityId,
        schedule: { path: ['kind'], equals: 'Recurring' },
        deletedAt: null,
        ...(filters?.status ? { status: filters.status } : {}),
      },
      take: filters?.limit,
      skip: filters?.offset,
      orderBy: { createdAt: 'desc' },
    });
    return this.hydrateTemplates(
      identityId,
      data.map((record: PrismaTaskPlan) => this.mapToEntity(record)),
    );
  }

  async findByGoalAndKeyResultId(
    identityId: string,
    goalId: string,
    keyResultId: string,
  ): Promise<TaskPlan[]> {
    const data = await this.db.taskPlan.findMany({
      where: {
        identityId,
        goalId,
        keyResultId,
        deletedAt: null,
      },
      orderBy: { createdAt: 'desc' },
    });
    return this.hydrateTemplates(
      identityId,
      data.map((record: PrismaTaskPlan) => this.mapToEntity(record)),
    );
  }

  async countTasks(identityId: string, filters?: TaskFilters): Promise<number> {
    return this.db.taskPlan.count({
      where: {
        identityId,
        deletedAt: null,
        ...(filters?.status ? { status: filters.status } : {}),
      },
    });
  }

  /**
   * Persist plans sequentially on the bound client.
   * Avoid nested `$transaction` when already inside an interactive transaction.
   */
  async saveBatch(plans: TaskPlan[]): Promise<void> {
    for (const plan of plans) {
      await this.persist(plan);
    }
  }

  async deleteBatch(identityId: string, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.db.taskPlan.deleteMany({
      where: { id: { in: ids }, identityId },
    });
  }
}

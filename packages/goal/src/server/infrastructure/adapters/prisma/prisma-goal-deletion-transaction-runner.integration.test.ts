import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cleanAll,
  disconnectPrisma,
  getPrisma,
  seedAccount,
} from '@memoflow/test-utils/setup/integration-helpers';
import { GoalPolicy } from '../../../domain';
import { DeleteGoalUseCase } from '../../../application/use-cases/commands/delete-goal.use-case';
import { PermanentlyDeleteGoalUseCase } from '../../../application/use-cases/commands/permanently-delete-goal.use-case';
import { GoalPrismaRepository } from './goal-prisma.repository';
import { PrismaGoalDeletionTransactionRunner } from './prisma-goal-deletion-transaction-runner';

const IDENTITY_ID = 'relation-delete-identity';
const GOAL_ID = 'IGoalId_550e8400-e29b-41d4-a716-446655440720';
const DOCUMENT_ID = 'kdoc_550e8400-e29b-41d4-a716-446655440721';

async function seedGoalWithRelation() {
  const db = await getPrisma();
  await seedAccount({ id: IDENTITY_ID });
  await db.goal.create({
    data: {
      id: GOAL_ID,
      identityId: IDENTITY_ID,
      name: 'Atomic relation cleanup',
      status: 'InProgress',
      version: 1,
    },
  });
  await db.relation.create({
    data: {
      id: 'relation-delete-1',
      identityId: IDENTITY_ID,
      subjectType: 'goal',
      subjectId: GOAL_ID,
      relationType: 'related',
      objectType: 'note',
      objectId: DOCUMENT_ID,
    },
  });
  return db;
}

const noTaskBindings = {
  checkActiveTaskBindings: async () => ({
    hasActiveBindings: false,
    activeCount: 0,
    activeBindings: [],
  }),
};

describe('Prisma Goal deletion + Shared Relation cleanup transaction', () => {
  beforeEach(async () => {
    await cleanAll();
  });

  afterAll(async () => {
    await cleanAll();
    await disconnectPrisma();
  });

  it('preserves the Closed plan and removes its binding before the archived Goal cascades', async () => {
    const db = await seedGoalWithRelation();
    const keyResultId = 'IKeyResultId_550e8400-e29b-41d4-a716-446655440722';
    await db.goal.update({ where: { id: GOAL_ID }, data: { archivedAt: new Date() } });
    await db.keyResult.create({
      data: {
        id: keyResultId,
        goalId: GOAL_ID,
        identityId: IDENTITY_ID,
        title: 'Ship',
        aggregationMethod: 'Sum',
        targetValue: 10,
      },
    });
    const plan = await db.taskPlan.create({
      data: {
        id: 'closed-plan',
        identityId: IDENTITY_ID,
        name: 'Ship',
        status: 'Closed',
        outcome: 'Succeeded',
        closedAt: new Date(),
        schedule: { kind: 'OneTime', date: '2026-12-13', timing: { kind: 'AllDay' } },
        goalId: GOAL_ID,
        keyResultId,
        goalProgressMode: 'Fixed',
        goalProgressTrigger: 'EachCompletion',
        goalRecordValue: 2,
      },
    });
    const useCase = new PermanentlyDeleteGoalUseCase(
      new GoalPolicy(),
      new PrismaGoalDeletionTransactionRunner(db, (tx) => ({
        unlinkAllForGoal: async (identityId, subjectId) =>
          (await tx.relation.deleteMany({ where: { identityId, subjectId } })).count,
      })),
    );
    await expect(useCase.execute(GOAL_ID, IDENTITY_ID, 1)).resolves.toMatchObject({ ok: true });
    expect(await db.goal.findUnique({ where: { id: GOAL_ID } })).toBeNull();
    expect(await db.keyResult.findUnique({ where: { id: keyResultId } })).toBeNull();
    expect(await db.taskPlan.findUnique({ where: { id: plan.id } })).toMatchObject({
      version: plan.version + 1,
      status: 'Closed',
      outcome: 'Succeeded',
      goalId: null,
      keyResultId: null,
      goalProgressMode: null,
      goalProgressTrigger: null,
      goalRecordValue: null,
      goalSuggestedValue: null,
    });
  });

  it('commits soft-delete and Relation unlink atomically', async () => {
    const db = await seedGoalWithRelation();
    const useCase = new DeleteGoalUseCase(
      new GoalPrismaRepository(db),
      new GoalPolicy(),
      noTaskBindings,
      new PrismaGoalDeletionTransactionRunner(db, (tx) => ({
        unlinkAllForGoal: async (identityId, goalId) =>
          (
            await tx.relation.deleteMany({
              where: {
                identityId,
                OR: [
                  { subjectType: 'goal', subjectId: goalId },
                  { objectType: 'goal', objectId: goalId },
                ],
              },
            })
          ).count,
      })),
    );

    await expect(useCase.execute(GOAL_ID, IDENTITY_ID, 1)).resolves.toMatchObject({ ok: true });
    const [goal, relationCount] = await Promise.all([
      db.goal.findUnique({ where: { id: GOAL_ID } }),
      db.relation.count({ where: { identityId: IDENTITY_ID, subjectId: GOAL_ID } }),
    ]);
    expect(goal?.deletedAt).not.toBeNull();
    expect(goal?.version).toBe(2);
    expect(relationCount).toBe(0);
  });

  it('rolls Goal mutation back when Shared Relation cleanup fails', async () => {
    const db = await seedGoalWithRelation();
    const useCase = new DeleteGoalUseCase(
      new GoalPrismaRepository(db),
      new GoalPolicy(),
      noTaskBindings,
      new PrismaGoalDeletionTransactionRunner(db, () => ({
        unlinkAllForGoal: async () => {
          throw new Error('relation cleanup unavailable');
        },
      })),
    );

    await expect(useCase.execute(GOAL_ID, IDENTITY_ID, 1)).rejects.toThrow(
      'relation cleanup unavailable',
    );
    const [goal, relationCount] = await Promise.all([
      db.goal.findUnique({ where: { id: GOAL_ID } }),
      db.relation.count({ where: { identityId: IDENTITY_ID, subjectId: GOAL_ID } }),
    ]);
    expect(goal?.deletedAt).toBeNull();
    expect(goal?.version).toBe(1);
    expect(relationCount).toBe(1);
  });
});

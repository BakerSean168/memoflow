import { createSchedulerPowerSyncRepositories } from '@memoflow/scheduler';
import { createSchedulePowerSyncModule } from '@memoflow/schedule';
import { afterEach, expect, it, vi } from 'vitest';
import { GatewayGoalReceiptSchema } from '@memoflow/agent-gateway';
import { PermissionLocalRepository } from '@memoflow/ai';
import { createTimeContext } from '@memoflow/time';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { createT3BusinessTools } from './t3-business-tools';
const identityId = 'IdentityId_00000000-0000-4000-8000-000000000001';
const planId = 'ITaskPlanId_00000000-0000-4000-8000-000000000001';
const caller = {
  agentId: 'agent',
  runtimeMode: 'auto',
  threadId: 'thread',
  runId: 'run',
  signal: new AbortController().signal,
  ask: async () => 'allow' as const,
};
const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  cleanups.splice(0).forEach((close) => close());
});
function fixture(calendar: boolean | 'owner' = true) {
  const { db, sql, close } = createPowerSyncSqliteFixture();
  cleanups.push(close);
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-02T03:30:00Z'));
  const listSchedules = vi.fn(async () => ({ items: [], hasMore: false }));
  const { invoke, definitions } = createT3BusinessTools({
    db,
    identityId,
    isActive: () => true,
    time: {
      getUserTimeContext: async () =>
        createTimeContext({ timeZone: 'America/New_York', weekStartsOn: 1 }),
    },
    schedules:
      calendar === 'owner'
        ? createSchedulePowerSyncModule(
            db,
            createSchedulerPowerSyncRepositories(db).leaseCoordinator,
          ).eventApi
        : calendar
          ? { listSchedules, getSchedule: vi.fn() }
          : undefined,
  });
  const permissions = new PermissionLocalRepository(db);
  const deny = (object: 'task' | 'schedule' | 'goal') =>
    permissions.saveRule(identityId, {
      id: 'deny-' + object,
      agentId: caller.agentId,
      object,
      action: 'read',
      effect: 'deny',
      source: 'user',
    });
  function seed() {
    const schedule = {
      kind: 'Recurring',
      startDate: '2026-10-31',
      timing: { kind: 'AllDay' },
      recurrence: { frequency: 'Daily', interval: 1, byWeekday: [], end: { kind: 'Never' } },
    };
    sql
      .prepare(
        "INSERT INTO task_plans(id,identity_id,name,status,outcome,completion_policy,importance,schedule,version,created_at,updated_at) VALUES(?,?,'Walk','Active','Open','AllowCorrection','Moderate',?,1,'2026-10-01T00:00:00Z','2026-10-01T00:00:00Z')",
      )
      .run(planId, identityId, JSON.stringify(schedule));
    for (const [i, date] of ['2026-10-31', '2026-11-01', '2026-11-02'].entries()) {
      sql
        .prepare(
          "INSERT INTO task_occurrences(id,plan_id,identity_id,occurrence_key,schedule_date,schedule_timing,importance_snapshot,status,result,version,created_at,updated_at) VALUES(?,?,?,?,?,?,'Moderate',?,?,1,'2026-10-01T00:00:00Z','2026-10-01T00:00:00Z')",
        )
        .run(
          'ITaskOccurrenceId_00000000-0000-4000-8000-00000000000' + i,
          planId,
          identityId,
          date,
          date,
          JSON.stringify(schedule.timing),
          i === 1 ? 'Completed' : 'Pending',
          i === 1
            ? JSON.stringify({
                kind: 'Completed',
                recordedAt: Date.now(),
                note: 'private completion',
              })
            : null,
        );
    }
  }
  return { invoke, definitions, deny, seed, listSchedules, sql };
}
it('keeps backlog separate on a 25-hour day and counts instances within the user week', async () => {
  const { invoke, definitions, seed, listSchedules } = fixture();
  seed();
  expect(definitions.filter((t) => t.name.endsWith('_overview')).map((t) => t.readOnly)).toEqual([
    true,
    true,
  ]);
  const startTime = Date.parse('2026-11-01T04:00:00Z');
  const endExclusive = Date.parse('2026-11-02T05:00:00Z');
  await expect(
    invoke('task_period_overview', { period: 'today', limit: 1 }, caller),
  ).resolves.toMatchObject({
    startTime,
    endExclusive,
    timeZone: 'America/New_York',
    scheduled: 1,
    completed: 1,
    overdue: 0,
    truncated: false,
    items: [{ planId, status: 'Completed' }],
    backlog: { items: [{ planId, isOverdue: true }], truncated: false },
    schedules: { status: 'available', items: [] },
  });
  expect(listSchedules).toHaveBeenCalledWith(
    { startTime, endTime: endExclusive, limit: 1 },
    expect.objectContaining({ identityId }),
    expect.anything(),
  );
  await expect(
    invoke('task_period_overview', { period: 'week', limit: 1 }, caller),
  ).resolves.toMatchObject({
    startTime: Date.parse('2026-10-26T04:00:00Z'),
    endExclusive,
    scheduled: 1,
    completed: 0,
    overdue: 1,
    truncated: true,
  });
  await expect(invoke('task_plan_get', { id: planId }, caller)).resolves.toMatchObject({
    plan: { schedule: { kind: 'Recurring' } },
  });
});
it('distinguishes unavailable and denied calendars from empty data and enforces the primary scope', async () => {
  const input = { period: 'week' };
  await expect(fixture(false).invoke('task_period_overview', input, caller)).resolves.toMatchObject(
    { scheduled: 0, schedules: { status: 'unavailable' } },
  );
  const { invoke, deny, listSchedules } = fixture();
  listSchedules.mockRejectedValueOnce(new Error('private'));
  expect((await invoke('task_period_overview', input, caller)).schedules).toEqual({
    status: 'unavailable',
  });
  await deny('schedule');
  expect((await invoke('task_period_overview', input, caller)).schedules).toEqual({
    status: 'denied',
  });
  expect(listSchedules).toHaveBeenCalledTimes(1);
  await deny('task');
  await expect(invoke('task_period_overview', input, caller)).rejects.toThrow('PERMISSION_DENIED');
  await expect(
    invoke('task_period_overview', { ...input, identityId: 'other' }, caller),
  ).rejects.toThrow('VALIDATION_ERROR');
});
it('returns only explicit owner bindings, with separate Goal and Task decisions', async () => {
  const { invoke, seed, deny, sql } = fixture();
  const {
    result: { goalId: id },
  } = GatewayGoalReceiptSchema.parse(
    await invoke('goal_create', { idempotencyKey: 'goal-1', goal: { name: 'Walk' } }, caller),
  );
  seed();
  const read = () => invoke('goal_task_overview', { id }, caller);
  await expect(read()).resolves.toMatchObject({
    plans: { summary: { total: 0 }, page: { items: [] } },
  });
  sql.prepare('UPDATE task_plans SET goal_id=?').run(id);
  await expect(read()).resolves.toMatchObject({
    goal: { id },
    plans: {
      summary: { total: 1, active: 1, completed: 0 },
      page: { items: [{ taskPlanId: planId }] },
      truncated: false,
    },
  });
  await deny('task');
  expect((await read()).plans).toEqual({ status: 'denied' });
  await deny('goal');
  await expect(read()).rejects.toThrow('PERMISSION_DENIED');
});

it('includes a timed event spanning midnight through the Calendar owner', async () => {
  const { invoke, seed } = fixture('owner');
  seed();
  const range = {
    kind: 'Timed',
    start: Date.parse('2026-11-01T03:00:00Z'),
    end: Date.parse('2026-11-01T05:00:00Z'),
  };
  const { id } = await invoke('schedule_create', { name: 'Review', range }, caller);
  const overview = await invoke('task_period_overview', { period: 'week' }, caller);
  expect(JSON.stringify(overview)).not.toContain('private completion');
  expect(overview).toMatchObject({
    scheduled: 2,
    completed: 1,
    schedules: { status: 'available', items: [{ id, title: 'Review', range }] },
  });
  await expect(invoke('task_period_overview', { period: 'today' }, caller)).resolves.toMatchObject({
    schedules: { items: [{ id }] },
  });
});

it('separates a TaskPlan definition from its stored occurrence instances', async () => {
  const { invoke, seed, deny } = fixture();
  seed();
  const readPlan = () => invoke('task_plan_instances', { taskPlanId: planId }, caller);
  const overview = await readPlan();
  expect(overview.plan).toMatchObject({
    id: planId,
    status: 'Active',
    outcome: 'Open',
    schedule: { kind: 'Recurring' },
  });
  // Only stored occurrences inside the caller's 30-day window: 10-31 is outside it.
  expect(overview.instances).toMatchObject([
    { planId, scheduleSnapshot: { date: '2026-11-01' } },
    { planId, scheduleSnapshot: { date: '2026-11-02' } },
  ]);
  // A single occurrence id resolves to its owning plan, never to a plan by name.
  await expect(
    invoke(
      'task_plan_instances',
      { taskOccurrenceId: 'ITaskOccurrenceId_00000000-0000-4000-8000-000000000002' },
      caller,
    ),
  ).resolves.toMatchObject({ plan: { id: planId }, instances: { 0: { planId } } });
  await expect(invoke('task_plan_instances', {}, caller)).rejects.toThrow('VALIDATION_ERROR');
  await expect(
    invoke(
      'task_plan_instances',
      {
        taskPlanId: planId,
        taskOccurrenceId: 'ITaskOccurrenceId_00000000-0000-4000-8000-000000000002',
      },
      caller,
    ),
  ).rejects.toThrow('VALIDATION_ERROR');
  await deny('task');
  await expect(readPlan()).rejects.toThrow('PERMISSION_DENIED');
});

it('reports a OneTime plan definition with no stored instances and denies Task reads', async () => {
  const { invoke, sql, deny } = fixture();
  const schedule = {
    kind: 'OneTime',
    date: '2026-11-02',
    timing: { kind: 'AllDay' },
  };
  sql
    .prepare(
      "INSERT INTO task_plans(id,identity_id,name,status,outcome,completion_policy,importance,schedule,version,created_at,updated_at) VALUES(?,?,'One off','Active','Open','AllowCorrection','Moderate',?,1,'2026-10-01T00:00:00Z','2026-10-01T00:00:00Z')",
    )
    .run(planId, identityId, JSON.stringify(schedule));
  await expect(
    invoke('task_plan_instances', { taskPlanId: planId }, caller),
  ).resolves.toMatchObject({
    plan: { id: planId, schedule: { kind: 'OneTime', date: '2026-11-02' } },
    instances: [],
  });
  await deny('task');
  await expect(invoke('task_plan_instances', { taskPlanId: planId }, caller)).rejects.toThrow(
    'PERMISSION_DENIED',
  );
});

it('reads owner-derived Key Result progress and keeps progress out of direct KR writes', async () => {
  const { invoke, sql } = fixture();
  const created = GatewayGoalReceiptSchema.parse(
    await invoke(
      'goal_create',
      {
        idempotencyKey: 'kr-goal-1',
        goal: {
          name: 'Quarterly',
          initialKeyResults: [{ title: 'Ship KR', targetValue: 100, currentValue: 50, weight: 3 }],
        },
      },
      caller,
    ),
  );
  const id = created.result.goalId;
  // goal_get projects the KR and the progress the Goal owner derives from measurement inputs.
  const got = await invoke('goal_get', { id }, caller);
  expect(got).toMatchObject({
    goal: {
      id,
      keyResults: [
        {
          title: 'Ship KR',
          progressPercentage: 50,
          isCompleted: false,
          progress: { initialValue: 0, currentValue: 50, targetValue: 100 },
        },
      ],
    },
  });
  const krId = (got as { goal: { keyResults: { id: string }[] } }).goal.keyResults[0]!.id;
  // The dedicated Goal/KR progress overview returns the same derived value.
  const overview = await invoke('goal_task_overview', { id }, caller);
  expect(overview).toMatchObject({
    goal: { keyResults: [{ id: krId, progressPercentage: 50, isCompleted: false }] },
  });
  // A derived progress field is never accepted as an authoritative KR write input.
  await expect(
    invoke(
      'goal_key_result_update',
      {
        idempotencyKey: 'kr-write-progress',
        goalId: id,
        keyResultId: krId,
        changes: { expectedVersion: created.result.goalVersion, progressPercentage: 80 },
      },
      caller,
    ),
  ).rejects.toThrow('VALIDATION_ERROR');
  // Changing the measurement input recomputes the derived progress on the next read.
  await invoke(
    'goal_key_result_update',
    {
      idempotencyKey: 'kr-write-target',
      goalId: id,
      keyResultId: krId,
      changes: { expectedVersion: created.result.goalVersion, targetValue: 50 },
    },
    caller,
  );
  const reread = await invoke('goal_get', { id }, caller);
  const rereadGoal = (
    reread as { goal: { version: number; keyResults: Record<string, unknown>[] } }
  ).goal;
  expect(rereadGoal.keyResults[0]).toMatchObject({ progressPercentage: 100, isCompleted: true });
  // A KR added through its Goal owner is owner-scoped and read back with derived progress.
  const second = await invoke(
    'goal_key_result_create',
    {
      idempotencyKey: 'kr-create-2',
      goalId: id,
      keyResult: { expectedVersion: rereadGoal.version, title: 'Publish KR', targetValue: 10 },
    },
    caller,
  );
  expect(second).toMatchObject({
    result: { affectedEntityIds: { keyResultIds: [expect.any(String)] } },
  });
  expect(sql.prepare('SELECT COUNT(*) AS n FROM key_results').get()).toMatchObject({ n: 2 });
  // An unknown Goal is an explicit NOT_FOUND, never a partial or guessed progress payload.
  await expect(
    invoke('goal_get', { id: 'IGoalId_00000000-0000-4000-8000-0000000000ff' }, caller),
  ).rejects.toThrow('NOT_FOUND');
});

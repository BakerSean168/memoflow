import type { ReadToolCall } from '@memoflow/agent-gateway/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  ExternalGoalSchema,
  ExternalScheduleSchema,
  GatewayReadError,
  GoalGetInputSchema,
} from '@memoflow/agent-gateway';
import type { LocalToolContext } from '@memoflow/ai';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import { PowerSyncTaskBindingReadPort } from '@memoflow/task';
import {
  TaskGoalContextPageRequestSchema,
  TaskGoalContextPageSchema,
  TaskGoalContextSummarySchema,
  TaskReadOccurrenceSchema,
} from '@memoflow/task-contracts';
import { createTimeFacade, type UserTimeContextPort } from '@memoflow/time';
import { IdentityId } from '@memoflow/utils/domain';
import { ownerResult } from '../modules/ai/local-agent-tools-domains';
import type { LocalAgentOwnerReadPorts } from '../modules/ai/local-agent-tools-read-ports';
import { createLocalReadCall } from '../modules/ai/local-agent-tools-read-tools';

const annotations = { readOnlyHint: true, openWorldHint: false };
const unavailable = z.strictObject({ status: z.enum(['denied', 'unavailable']) });
const goalFacts = ExternalGoalSchema.pick({
  id: true,
  name: true,
  version: true,
  updatedAt: true,
  status: true,
  overallProgress: true,
  keyResults: true,
});
const plans = z.strictObject({
  status: z.literal('available'),
  summary: TaskGoalContextSummarySchema,
  page: TaskGoalContextPageSchema,
  truncated: z.boolean(),
});
const event = ExternalScheduleSchema.pick({ id: true, title: true, range: true }).strip();
const calendarFacts = z.strictObject({
  status: z.literal('available'),
  items: z.array(event),
  truncated: z.boolean(),
});
const occurrence = TaskReadOccurrenceSchema.pick({
  id: true,
  planId: true,
  scheduleSnapshot: true,
  status: true,
  dueAt: true,
  isOverdue: true,
  actualStartAt: true,
}).strip();
const count = z.number().int().nonnegative();

// Each secondary domain runs through its own policy, audit, scope and byte checks.
function section(result: Awaited<ReturnType<ReadToolCall>>) {
  if (!result.isError) return result.structuredContent;
  return { status: result.content[0]?.text === 'PERMISSION_DENIED' ? 'denied' : 'unavailable' };
}

export function registerT3ReadOverviews(
  server: McpServer,
  context: LocalToolContext,
  reads: LocalAgentOwnerReadPorts,
  db: IElectronDatabase,
  time: UserTimeContextPort,
) {
  const call = createLocalReadCall(context);
  const { identityId, deadlineAt, signal } = context;
  const budget = { deadlineAt, signal };
  const bindings = new PowerSyncTaskBindingReadPort(db, time);
  server.registerTool(
    'goal_task_overview',
    {
      description:
        'Read Goal/KR progress and explicitly linked task plans. Summary counts all linked plans (completed = Succeeded). Page with offset and limit. Expand taskPlanId with task_plan_get. No inferred links or causes.',
      annotations,
      inputSchema: GoalGetInputSchema.extend(TaskGoalContextPageRequestSchema.shape),
      outputSchema: z.strictObject({ goal: goalFacts, plans: z.union([plans, unavailable]) }),
    },
    ({ id, limit, offset }) =>
      call('goal_get', 'goals:read', async () => {
        const goal = await reads.goal.getGoal(id, context, budget);
        if (!goal) throw new GatewayReadError('NOT_FOUND');
        if ((goal.keyResults?.length ?? 0) > 100) throw new GatewayReadError('RESPONSE_TOO_LARGE');
        const facts = goalFacts.parse({
          id: goal.id,
          name: goal.name,
          status: goal.status,
          version: goal.version,
          updatedAt: goal.updatedAt,
          overallProgress: goal.overallProgress,
          keyResults: (goal.keyResults ?? []).map(
            ({ id, title, progress, progressPercentage, isCompleted }) => ({
              id,
              title,
              progress,
              progressPercentage,
              isCompleted,
            }),
          ),
        });
        const tasks = await call('task_plan_search', 'tasks:read', async () => {
          const page = await bindings.listTasksByGoal(identityId, id, { limit, offset });
          const summary = await bindings.getTaskGoalContextSummary(identityId, id);
          return plans.parse({
            status: 'available',
            summary,
            page,
            truncated: offset + page.items.length < page.total,
          });
        });
        return { goal: facts, plans: section(tasks) };
      }),
  );

  server.registerTool(
    'task_period_overview',
    {
      description:
        'Today or current week in user time. Counts cover returned scheduled occurrences only (Completed and owner isOverdue), not plans. Today includes earlier open backlog separately. Timed calendar events overlap [startTime,endExclusive). Expand via task_plan_get, task_occurrence_list or schedule_list.',
      annotations,
      inputSchema: z.strictObject({
        period: z.enum(['today', 'week']),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      outputSchema: z.strictObject({
        timeZone: z.string(),
        asOf: z.number(),
        startTime: z.number(),
        endExclusive: z.number(),
        scheduled: count,
        completed: count,
        overdue: count,
        items: z.array(occurrence),
        truncated: z.boolean(),
        backlog: z.strictObject({ items: z.array(occurrence), truncated: z.boolean() }).optional(),
        schedules: z.union([calendarFacts, unavailable]),
      }),
    },
    ({ period, limit }) =>
      call('task_occurrence_list', 'tasks:read', async () => {
        const userTime = await time.getUserTimeContext(identityId, budget);
        const { calendar } = createTimeFacade({ context: userTime });
        const asOf = Date.now();
        const today = period === 'today';
        const startTime = today ? calendar.startOfDay(asOf) : calendar.startOfWeek(asOf);
        const endExclusive = calendar.addDays(startTime, today ? 1 : 7);
        const query = {
          startDate: startTime,
          endDate: endExclusive - 1,
          limit,
          timeZone: userTime.timeZone,
          asOf,
        };
        const page = await reads.task.listTaskOccurrences(
          { ...query, includeOverdueOpen: false },
          context,
          budget,
        );
        const project = (item: (typeof page.items)[number]) => occurrence.parse(item);
        const items = page.items.map(project);
        // Oldest-first pagination must never let overdue work displace today's agenda.
        let backlog;
        if (today) {
          const prior = await reads.task.listTaskOccurrences(
            { ...query, limit: limit + 1, includeOverdueOpen: true },
            context,
            budget,
          );
          const before = prior.items.filter(
            (item) => item.scheduleSnapshot.date < calendar.toYmd(startTime),
          );
          backlog = {
            items: before.slice(0, limit).map(project),
            truncated: before.length > limit,
          };
        }
        const schedule = reads.schedule;
        const schedules = schedule
          ? section(
              await call('schedule_list', 'schedules:read', async () => {
                const range = { startTime, endTime: endExclusive };
                // The legacy schedule adapter maps owner failures to [], indistinguishable from an empty calendar.
                if (reads.scheduleEventApi) {
                  const rows = ownerResult(
                    await reads.scheduleEventApi.listEvents(
                      { ...range, identityId: IdentityId.of(identityId) },
                      context,
                    ),
                  );
                  if (!Array.isArray(rows)) throw new GatewayReadError('INTERNAL_ERROR');
                  return calendarFacts.parse({
                    status: 'available',
                    items: rows.slice(0, limit),
                    truncated: rows.length > limit,
                  });
                }
                const events = await schedule.listSchedules({ ...range, limit }, context, budget);
                return calendarFacts.parse({
                  status: 'available',
                  items: events.items,
                  truncated: events.hasMore,
                });
              }),
            )
          : { status: 'unavailable' };
        return {
          timeZone: page.timeZone,
          asOf,
          startTime,
          endExclusive,
          scheduled: items.length,
          completed: items.filter((item) => item.status === 'Completed').length,
          overdue: items.filter((item) => item.isOverdue).length,
          items,
          truncated: page.hasMore,
          backlog,
          schedules,
        };
      }),
  );
}

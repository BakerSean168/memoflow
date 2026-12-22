import type { ReadToolCall } from '@memoflow/agent-gateway/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  GatewayReadError,
  TaskOccurrenceGetInputSchema,
  TaskPlanGetInputSchema,
} from '@memoflow/agent-gateway';
import type { LocalToolContext } from '@memoflow/ai';
import { TaskPlanScheduleSchema, TaskReadOccurrenceSchema } from '@memoflow/task-contracts';
import { createTimeFacade, type UserTimeContextPort } from '@memoflow/time';
import type { LocalAgentOwnerReadPorts } from '../modules/ai/local-agent-tools-read-ports';
import { createLocalReadCall } from '../modules/ai/local-agent-tools-read-tools';

const annotations = { readOnlyHint: true, openWorldHint: false };
const unavailable = z.strictObject({ status: z.enum(['denied', 'unavailable']) });
const occurrence = TaskReadOccurrenceSchema.pick({
  id: true,
  planId: true,
  scheduleSnapshot: true,
  status: true,
  dueAt: true,
  isOverdue: true,
  actualStartAt: true,
}).strip();
const planFacts = z.strictObject({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  outcome: z.string(),
  schedule: TaskPlanScheduleSchema,
});

// Secondary Task reads keep their own policy, audit, scope and byte budget.
function section(result: Awaited<ReturnType<ReadToolCall>>) {
  if (!result.isError) return result.structuredContent;
  return { status: result.content[0]?.text === 'PERMISSION_DENIED' ? 'denied' : 'unavailable' };
}

/**
 * Keeps a TaskPlan (the recurring or one-time schedule definition) distinct from the
 * single TaskOccurrence instances it spawns. Accepts a plan id (taskPlanId) or an
 * occurrence id (taskOccurrenceId) to resolve the owning plan. Only stored occurrences
 * are returned; instances are never inferred from plan text, names or dates.
 */
export function registerT3GoalTaskTools(
  server: McpServer,
  context: LocalToolContext,
  reads: LocalAgentOwnerReadPorts,
  time: UserTimeContextPort,
) {
  const call = createLocalReadCall(context);
  const { identityId, deadlineAt, signal } = context;
  const budget = { deadlineAt, signal };
  server.registerTool(
    'task_plan_instances',
    {
      description:
        'Distinguish a TaskPlan schedule definition (Recurring or OneTime) from its single occurrence instances. Provide a plan id (taskPlanId) or an occurrence id (taskOccurrenceId) to resolve the owning plan. Returns plan facts (including schedule.kind) and the stored occurrences of that plan in the 30 days starting at the caller local day; instances are never synthesized. Expand an occurrence with task_occurrence_get.',
      annotations,
      inputSchema: z.strictObject({
        taskPlanId: TaskPlanGetInputSchema.shape.id.optional(),
        taskOccurrenceId: TaskOccurrenceGetInputSchema.shape.id.optional(),
      }),
      outputSchema: z.strictObject({
        plan: planFacts,
        instances: z.union([z.array(occurrence).max(100), unavailable]),
      }),
    },
    (input) => {
      if ((input.taskPlanId === undefined) === (input.taskOccurrenceId === undefined))
        throw new GatewayReadError('VALIDATION_ERROR');
      return call('task_plan_get', 'tasks:read', async () => {
        let planId = input.taskPlanId;
        if (input.taskOccurrenceId !== undefined) {
          const instance = await reads.task.getTaskOccurrence(
            input.taskOccurrenceId,
            context,
            budget,
          );
          if (!instance) throw new GatewayReadError('NOT_FOUND');
          planId = instance.planId;
        }
        if (planId === undefined) throw new GatewayReadError('VALIDATION_ERROR');
        const plan = await reads.task.getTaskPlan(planId, context, budget);
        if (!plan) throw new GatewayReadError('NOT_FOUND');
        const list = await call('task_occurrence_list', 'tasks:read', async () => {
          // Same left-closed, right-open user-day window as task_period_overview,
          // capped at the owner read maximum of 31 days.
          const userTime = await time.getUserTimeContext(identityId, budget);
          const { calendar } = createTimeFacade({ context: userTime });
          const now = Date.now();
          const startTime = calendar.startOfDay(now);
          // A fixed 30-day span never crosses the adapter's 31-day range bound when
          // the caller's day boundary includes a DST transition.
          const endDate = startTime + 30 * 86400000;
          const page = await reads.task.listTaskOccurrences(
            {
              startDate: startTime,
              endDate,
              includeOverdueOpen: false,
              limit: 100,
              timeZone: userTime.timeZone,
              asOf: now,
            },
            context,
            budget,
          );
          return page.items
            .filter((item) => item.planId === plan.id)
            .map((item) => occurrence.parse(item));
        });
        return {
          plan: planFacts.parse({
            id: plan.id,
            name: plan.name,
            status: plan.status,
            outcome: plan.outcome,
            schedule: plan.schedule,
          }),
          instances: section(list),
        };
      });
    },
  );
}

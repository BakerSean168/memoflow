/**
 * Destructive business tools for the Desktop local-agent host.
 *
 * Slice C: whole-TaskPlan delete. Unlike the reversible owner updates, deleting a
 * plan permanently removes the plan and every occurrence instance it generated,
 * so it maps to the `task.delete_permanent` high-risk operation. That operation
 * always asks for a fresh human confirmation (even under full_auto and never via a
 * remembered allow), and the version read before approval is rechecked inside the
 * owner transaction, so a plan that changed while the approval was pending fails
 * closed without touching any row.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { GatewayReadError, GatewayTaskUpdateSchema } from '@memoflow/agent-gateway';
import type { LocalToolContext } from '@memoflow/ai';
import type { Result } from '@memoflow/transport-contracts/result';
import type { LocalWriteCall } from '../modules/ai/local-agent-tools-write-call';

/** Narrow owner seam: delete one TaskPlan at a read-time version, hard mode only. */
export type DeleteTaskPlanFn = (
  planId: string,
  identityId: string,
  expectedVersion: number,
) => Promise<Result<void>>;

export interface DeleteToolOptions {
  readonly server: McpServer;
  readonly context: LocalToolContext;
  readonly writeCall: LocalWriteCall;
  readonly deleteTaskPlan?: DeleteTaskPlanFn;
}

const planIdSchema = GatewayTaskUpdateSchema.shape.planId;
const expectedVersionSchema = GatewayTaskUpdateSchema.shape.changes.shape.expectedVersion;

/** Strict owner input: a plan id plus the positive version read before approval. */
export const taskPlanDeleteInputSchema = z.strictObject({
  planId: planIdSchema,
  expectedVersion: expectedVersionSchema,
});
export const taskPlanDeleteOutputSchema = z.strictObject({
  planId: z.string(),
  deleted: z.literal(true),
});

export function registerT3DeleteTools(options: DeleteToolOptions): void {
  const { server, context, writeCall, deleteTaskPlan } = options;
  // No delete port or no task write scope? Publish nothing rather than a
  // half-authorized tool.
  if (!deleteTaskPlan || !context.writeScopes.includes('tasks:write')) return;
  server.registerTool(
    'task_plan_delete',
    {
      description:
        'Permanently delete one whole TaskPlan and every occurrence instance it generated. Pass the plan id and the version read before approval: the owner rechecks that version inside the delete transaction and returns CONFLICT if the plan changed while approval was pending, or NOT_FOUND if it is already gone. This is a high-risk deletion that needs a fresh human confirmation on every call.',
      inputSchema: taskPlanDeleteInputSchema,
      outputSchema: taskPlanDeleteOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (input) =>
      writeCall('task_plan_delete', 'tasks:write', async () => {
        const { planId, expectedVersion } = taskPlanDeleteInputSchema.parse(input);
        const result = await deleteTaskPlan(planId, context.identityId, expectedVersion);
        if (!result.ok) {
          const code = result.error.code;
          if (code === 'NOT_FOUND') throw new GatewayReadError('NOT_FOUND');
          if (code === 'CONFLICT') throw new GatewayReadError('CONFLICT');
          throw new GatewayReadError('INTERNAL_ERROR');
        }
        return taskPlanDeleteOutputSchema.parse({ planId, deleted: true });
      }),
  );
}

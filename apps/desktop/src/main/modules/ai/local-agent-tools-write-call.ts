/**
 * The authorized write-call adapter shared by every Desktop local-agent write
 * tool: it revalidates the caller's grant at the execution boundary and
 * normalizes owner failures into the gateway's failure codes.
 */
import { z } from 'zod';
import { GatewayReadError } from '@memoflow/agent-gateway';
import type { ReadToolCall } from '@memoflow/agent-gateway/server';
import { GoalAgentMutationError } from '@memoflow/goal';
import { TaskAgentMutationError } from '@memoflow/task';
import { RoutineAgentMutationError } from '@memoflow/routine';
import { LocalVaultRuntimeError } from '@memoflow/repository/electron';
import { GoalIntentCommitBlockedError } from '@memoflow/ai-contracts';
import { permissionOperationForTool, type LocalToolContext } from '@memoflow/ai';
import { BindGoalKnowledgeNoteError } from '../relation/bind-goal-knowledge-note';

/**
 * Host-local write tool names beyond the shared gateway union. Destructive tools
 * that only the Desktop host advertises (never the hosted MCP surface) extend the
 * union here instead of widening the shared ReadToolCall contract.
 */
type LocalWriteToolName = Parameters<ReadToolCall>[0] | 'task_plan_delete' | 'goal_delete';

export interface LocalWriteCall {
  <T extends object>(
    name: LocalWriteToolName,
    scope: Parameters<ReadToolCall>[1],
    work: () => Promise<T>,
  ): ReturnType<ReadToolCall>;
}

function localWriteFailureCode(error: unknown): string {
  if (
    error instanceof GoalAgentMutationError ||
    error instanceof TaskAgentMutationError ||
    error instanceof RoutineAgentMutationError ||
    error instanceof BindGoalKnowledgeNoteError ||
    error instanceof LocalVaultRuntimeError ||
    error instanceof GatewayReadError ||
    error instanceof GoalIntentCommitBlockedError
  )
    return error.code;
  if (error instanceof z.ZodError) return 'VALIDATION_ERROR';
  const failure = z
    .object({ code: z.enum(['LOCAL_AGENT_PERMISSION_DENIED', 'PERMISSION_DENIED']) })
    .safeParse(error);
  if (!failure.success) return 'INTERNAL_ERROR';
  return failure.data.code === 'PERMISSION_DENIED' ? 'PERMISSION_DENIED' : 'FORBIDDEN';
}

export function createLocalWriteCall(
  context: Pick<LocalToolContext, 'authorize' | 'executeAuthorized' | 'track'>,
): LocalWriteCall {
  return async <T extends object>(
    toolName: LocalWriteToolName,
    scope: Parameters<ReadToolCall>[1],
    work: () => Promise<T>,
  ) => {
    try {
      const operationId = permissionOperationForTool(toolName)?.id ?? toolName;
      const receipt = await context.executeAuthorized(operationId, toolName, async () => {
        // Revalidate the caller's current grant at the execution boundary;
        // the business policy check alone does not prove token scope.
        await context.authorize(scope);
        return context.track(work);
      });
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(receipt) }],
        structuredContent: receipt as Record<string, unknown>,
      };
    } catch (error) {
      const code = localWriteFailureCode(error);
      return {
        isError: true,
        content: [{ type: 'text' as const, text: code }],
      };
    }
  };
}

import { GatewayReadError } from '@memoflow/agent-gateway';
import type { ReadToolCall } from '@memoflow/agent-gateway/server';
import { permissionOperationForTool, type LocalToolContext } from '@memoflow/ai';

/** Authorized read-call adapter: rechecks the scope and the response budget. */
export function createLocalReadCall(
  context: Pick<LocalToolContext, 'authorize' | 'executeAuthorized' | 'track'>,
): ReadToolCall {
  return async (toolName, scope, work) => {
    try {
      const operationId = permissionOperationForTool(toolName)?.id ?? toolName;
      const result = await context.executeAuthorized(operationId, toolName, async () => {
        await context.authorize(scope);
        const value = await context.track(work);
        await context.authorize(scope);
        if (Buffer.byteLength(JSON.stringify(value)) > 120 * 1024)
          throw new GatewayReadError('RESPONSE_TOO_LARGE');
        return value;
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result as Record<string, unknown>,
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: error instanceof GatewayReadError ? error.code : 'FORBIDDEN',
          },
        ],
      };
    }
  };
}

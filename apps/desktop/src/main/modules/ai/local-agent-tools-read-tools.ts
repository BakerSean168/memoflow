/**
 * Gateway read tools for the Desktop local-agent host.
 *
 * The read surface is the shared gateway registration: the same descriptors,
 * cursor signing and bounded projections hosted MCP uses. Only the owner read
 * ports and the authorized read-call adapter are Desktop-specific.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import { GatewayReadError } from '@memoflow/agent-gateway';
import { registerReadTools } from '@memoflow/agent-gateway/server';
import type { ReadToolCall } from '@memoflow/agent-gateway/server';
import { permissionOperationForTool, type LocalToolContext } from '@memoflow/ai';
import type { DesktopLocalAgentToolsDomains } from './local-agent-tools-domains';
import type { LocalAgentOwnerReadPorts } from './local-agent-tools-read-ports';

export interface GatewayReadToolsOptions {
  readonly server: McpServer;
  readonly context: LocalToolContext;
  readonly reads: LocalAgentOwnerReadPorts;
  readonly domains: DesktopLocalAgentToolsDomains | undefined;
}

export function registerGatewayReadTools(options: GatewayReadToolsOptions): void {
  const { server, context, reads, domains } = options;
  const { goal, task, routine, notification, schedule, relation, cursorSecret } = reads;
  registerReadTools(
    server,
    {
      cursorSecret,
      tasks: task,
      goals: goal,
      routines: routine,
      ...(notification ? { notifications: notification } : {}),
      ...(schedule ? { schedules: schedule } : {}),
      ...(domains?.labels ? { labels: domains.labels } : {}),
      ...(domains?.agents ? { agents: domains.agents } : {}),
      ...(relation ? { relations: relation } : {}),
    },
    context,
    { deadlineAt: context.deadlineAt, signal: context.signal },
    [
      'goals:read',
      'tasks:read',
      'routines:read',
      ...(notification ? ['notifications:read'] : []),
      ...(schedule ? ['schedules:read'] : []),
      ...(domains?.labels ? ['labels:read'] : []),
      ...(domains?.agents ? ['ai:read'] : []),
      ...(relation ? ['relations:read', 'relations:write'] : []),
    ],
    createLocalReadCall(context),
  );
}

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

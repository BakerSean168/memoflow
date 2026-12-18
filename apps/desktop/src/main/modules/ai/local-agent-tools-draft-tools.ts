/**
 * Owner draft tools for the Desktop local-agent host.
 *
 * Drafts are the review step before an owner mutation: create persists an
 * immutable draft, list/discard operate on the reviewed revision, and apply
 * replays idempotently through the owning domain. All four calls run under the
 * same authorized write-call adapter as direct writes.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { GatewayGoalCreateSchema, GatewayTaskCreateSchema } from '@memoflow/agent-gateway';
import type { ReadToolCall } from '@memoflow/agent-gateway/server';
import type { LocalToolContext } from '@memoflow/ai';
import type { LocalAgentWritePorts } from './local-agent-tools-write-ports';

export interface OwnerDraftToolsOptions {
  readonly server: McpServer;
  readonly context: LocalToolContext;
  readonly ports: LocalAgentWritePorts;
  readonly writeCall: ReadToolCall;
}

export function registerOwnerDraftTools(options: OwnerDraftToolsOptions): void {
  const { server, context, ports, writeCall } = options;
  const { taskWrites, goalWrites, mutationAuthority, goalCreationAuthority } = ports;
  const taskRequest = () => ({
    identityId: context.identityId,
    requestId: context.runId || context.connectionId,
    traceId: context.runId || context.connectionId,
    startedAt: Date.now(),
    source: 'http' as const,
  });
  server.registerTool(
    'task_draft_create',
    {
      inputSchema: GatewayTaskCreateSchema,
      description: 'Persist an immutable Task owner draft for review before apply.',
    },
    (input) =>
      writeCall('task_plan_create', 'tasks:write', () =>
        taskWrites.saveDraft(input, taskRequest(), mutationAuthority('tasks:write')),
      ),
  );
  server.registerTool(
    'task_draft_list',
    {
      inputSchema: z.object({}).strict(),
      description: 'List Task owner drafts for this connection.',
    },
    () =>
      writeCall('task_plan_create', 'tasks:write', async () => ({
        drafts: await taskWrites.listDrafts(taskRequest(), mutationAuthority('tasks:write')),
      })),
  );
  server.registerTool(
    'task_draft_discard',
    {
      inputSchema: z
        .object({ draftId: z.string().min(1), expectedRevision: z.number().int().positive() })
        .strict(),
      description: 'Discard the reviewed revision of a Task owner draft.',
    },
    (input) =>
      writeCall('task_plan_create', 'tasks:write', async () => {
        await taskWrites.discardDraft(input, taskRequest(), mutationAuthority('tasks:write'));
        return { discarded: true };
      }),
  );
  server.registerTool(
    'task_draft_apply',
    {
      inputSchema: z
        .object({ draftId: z.string().min(1), expectedRevision: z.number().int().positive() })
        .strict(),
      description:
        'Confirm and apply a reviewed Task draft revision through the Task owner; replay returns its receipt.',
    },
    (input) =>
      writeCall('task_plan_create', 'tasks:write', () =>
        taskWrites.applyDraft(input, taskRequest(), mutationAuthority('tasks:write')),
      ),
  );
  server.registerTool(
    'goal_draft_create',
    {
      inputSchema: GatewayGoalCreateSchema,
      description: 'Persist an immutable Goal owner draft for review before apply.',
    },
    (input) =>
      writeCall('goal_create', 'goals:write', () =>
        goalWrites.saveDraft(input, taskRequest(), goalCreationAuthority()),
      ),
  );
  server.registerTool(
    'goal_draft_list',
    {
      inputSchema: z.object({}).strict(),
      description: 'List Goal owner drafts for this connection.',
    },
    () =>
      writeCall('goal_create', 'goals:write', async () => ({
        drafts: await goalWrites.listDrafts(taskRequest(), mutationAuthority('goals:write')),
      })),
  );
  server.registerTool(
    'goal_draft_discard',
    {
      inputSchema: z
        .object({ draftId: z.string().min(1), expectedRevision: z.number().int().positive() })
        .strict(),
      description: 'Discard the reviewed revision of a Goal owner draft.',
    },
    (input) =>
      writeCall('goal_create', 'goals:write', async () => {
        await goalWrites.discardDraft(input, taskRequest(), mutationAuthority('goals:write'));
        return { discarded: true };
      }),
  );
  server.registerTool(
    'goal_draft_apply',
    {
      inputSchema: z
        .object({ draftId: z.string().min(1), expectedRevision: z.number().int().positive() })
        .strict(),
      description:
        'Confirm and apply a reviewed Goal draft revision through the Goal owner; replay returns its receipt.',
    },
    (input) =>
      writeCall('goal_create', 'goals:write', () =>
        goalWrites.applyDraft(input, taskRequest(), goalCreationAuthority()),
      ),
  );
}

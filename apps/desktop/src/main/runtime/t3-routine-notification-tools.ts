/**
 * Isolated Routine + Notification tool module for T3 (#1807).
 *
 * Registers `routine_*` and `notification_*` tools against the owner-selected
 * `DesktopLocalAgentToolsDomains.routineQuery` / `.notifications` ports. It is
 * intentionally NOT wired into `t3-business-tools.ts` or
 * `profile-composition.ts`: that host composition belongs to #1805, so this
 * module only exposes a self-contained `createT3RoutineNotificationTools`.
 *
 * Every tool reuses the canonical agent-gateway descriptors
 * (`readToolDescriptors` / `writeToolDescriptors`), the existing
 * `GatewayRoutine*` and notification write contracts, and the existing
 * `@memoflow/ai` operation catalog entries (`routine.*` / `notification.*`).
 * A port that is absent or a scope that is missing removes the matching tool
 * instead of weakening authorization. The owner identity always comes from the
 * caller binding, never from tool arguments.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  GatewayFailureCodeSchema,
  GatewayReadError,
  NotificationMarkReadOutputSchema,
  NotificationMarkUnreadOutputSchema,
  NotificationPreferencesOutputSchema,
  projectNotificationFact,
  projectNotificationPreferences,
  writeToolDescriptors,
  type GatewayWriteAuthority,
  type GatewayWritePort,
  type NotificationReadPort,
  type RoutineReadPort,
} from '@memoflow/agent-gateway';
import { registerReadTools, registerWriteTools } from '@memoflow/agent-gateway/server';
import {
  executeAuthorized,
  PermissionDeniedError,
  PermissionLocalRepository,
  type LocalToolContext,
} from '@memoflow/ai';
import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import { createRoutinePowerSyncAgentMutations } from '@memoflow/routine';
import type { Result } from '@memoflow/transport-contracts/result';
import {
  bindNotificationReadPort,
  isNotificationInbox,
  ownerResult,
  type DesktopLocalAgentToolsDomains,
} from '../modules/ai/local-agent-tools-domains';
import { createLocalReadCall } from '../modules/ai/local-agent-tools-read-tools';
import { createLocalWriteCall } from '../modules/ai/local-agent-tools-write-call';

/** Scopes that gate the Routine and Notification tools registered here. */
export const routineNotificationToolScopes = [
  'routines:read',
  'routines:write',
  'notifications:read',
  'notifications:write',
] as const;

/** Canonical tool names registered by this module (read + write). */
export const routineNotificationToolNames = [
  'routine_get',
  'routine_list',
  'routine_upcoming',
  'routine_create',
  'routine_update',
  'routine_delete',
  'routine_pause',
  'routine_override',
  'notification_get',
  'notification_list',
  'notification_unread_count',
  'notification_preferences_get',
  'notification_mark_read',
  'notification_mark_unread',
  'notification_preferences_update',
] as const;

const readScopes: readonly string[] = ['routines:read', 'notifications:read'];
const writeScopes: readonly string[] = ['routines:write', 'notifications:write'];
const allowedScopes = new Set<string>(routineNotificationToolScopes);

/** Caller identity supplied by the authenticated T3 host, never by tool arguments. */
export interface T3RoutineNotificationCaller {
  threadId: string;
  runId: string;
  agentId: string;
  signal: AbortSignal;
  requestId?: string;
  goalIntent?: string;
  ask?(operationId: string): Promise<'allow' | 'deny' | 'timeout'>;
}

export type T3RoutineNotificationDomains = Pick<
  DesktopLocalAgentToolsDomains,
  'routineQuery' | 'notifications'
>;

export interface T3RoutineNotificationToolOptions extends T3RoutineNotificationDomains {
  db: IElectronDatabase;
  identityId: string;
  isActive(): boolean;
}

type ToolResult = {
  isError?: boolean;
  content: { text: string }[];
  structuredContent?: Record<string, unknown>;
};

type Tool = {
  description: string;
  inputSchema: z.ZodType;
  outputSchema: z.ZodType;
  readOnly: boolean;
  call(input: unknown): Promise<ToolResult>;
};

export function createT3RoutineNotificationTools(options: T3RoutineNotificationToolOptions) {
  const { db, identityId, isActive, routineQuery, notifications } = options;
  const permissions = new PermissionLocalRepository(db);
  const notificationRead: NotificationReadPort | undefined = notifications
    ? bindNotificationReadPort(notifications)
    : undefined;
  const notificationInbox =
    notifications && isNotificationInbox(notifications) ? notifications : undefined;
  const routineWrites = createRoutinePowerSyncAgentMutations(db);
  const cursorSecret = randomBytes(32).toString('base64url');

  function bind(caller?: T3RoutineNotificationCaller) {
    const tools = new Map<string, Tool>();
    const requestId = caller?.requestId ?? randomUUID();
    const startedAt = Date.now();
    const signal = caller
      ? AbortSignal.any([caller.signal, AbortSignal.timeout(120_000)])
      : AbortSignal.abort();
    function check() {
      if (
        !caller ||
        signal.aborted ||
        !isActive() ||
        !identityId ||
        !caller.agentId ||
        !caller.runId ||
        !caller.threadId
      )
        throw new GatewayReadError('FORBIDDEN');
    }
    const context: LocalToolContext = {
      identityId,
      connectionId: caller?.agentId ?? '',
      conversationId: caller?.threadId ?? '',
      runId: caller?.runId ?? '',
      agentRunId: caller?.runId,
      threadId: caller?.threadId ?? '',
      goalIntent: caller?.goalIntent,
      source: 'ipc',
      requestId,
      traceId: requestId,
      startedAt,
      deadlineAt: startedAt + 120_000,
      signal,
      writeScopes,
      async authorize(scope) {
        check();
        if (!allowedScopes.has(scope)) throw new GatewayReadError('FORBIDDEN');
      },
      async track(work) {
        check();
        const result = await work();
        check();
        return result;
      },
      async executeAuthorized(operationId, _tool, work) {
        check();
        try {
          return await executeAuthorized(
            permissions,
            {
              owner: identityId,
              requestId,
              runId: context.runId,
              agentId: context.connectionId,
              applicationId: `t3:${context.connectionId}`,
              conversationId: context.conversationId,
              operationId,
              ask: async () => {
                check();
                return caller?.ask?.(operationId) ?? 'deny';
              },
            },
            async () => {
              check();
              return work();
            },
          );
        } catch (error) {
          if (error instanceof PermissionDeniedError)
            throw new GatewayReadError('PERMISSION_DENIED');
          throw error;
        }
      },
    };
    const routineAuthority = {
      connectionId: context.connectionId,
      authorize: (tx: Parameters<LocalToolContext['authorize']>[1]) =>
        context.authorize('routines:write', tx),
    };
    const writeAuthority: GatewayWriteAuthority = {
      connectionId: context.connectionId,
      credentialType: 'pat',
      scopes: writeScopes,
      authorize: () => context.authorize('read'),
    };
    const routinePort: RoutineReadPort | undefined = routineQuery
      ? {
          getConfigurationSnapshot: (ownerId) => routineQuery.getConfigurationSnapshot(ownerId),
          getUpcomingOccurrences: (ownerId, query) =>
            routineQuery.getUpcomingOccurrences(ownerId, query),
        }
      : undefined;
    const notificationTransition = async (
      authority: GatewayWriteAuthority,
      work: () => Promise<Result<unknown>>,
    ) => {
      if (!authority.scopes.includes('notifications:write'))
        throw new GatewayReadError('FORBIDDEN');
      await context.authorize('notifications:write');
      return projectNotificationFact(ownerResult(await work()));
    };
    const writes: Partial<GatewayWritePort> = {
      routineCreate: routineQuery
        ? (input, cx) =>
            routineWrites.create(
              writeToolDescriptors.routine_create.definition.inputSchema.parse(input),
              cx,
              routineAuthority,
            )
        : undefined,
      routineUpdate: routineQuery
        ? (input, cx) =>
            routineWrites.update(
              writeToolDescriptors.routine_update.definition.inputSchema.parse(input),
              cx,
              routineAuthority,
            )
        : undefined,
      routineDelete: routineQuery
        ? (input, cx) =>
            routineWrites.delete(
              writeToolDescriptors.routine_delete.definition.inputSchema.parse(input),
              cx,
              routineAuthority,
            )
        : undefined,
      routinePause: routineQuery
        ? (input, cx) =>
            routineWrites.pause(
              writeToolDescriptors.routine_pause.definition.inputSchema.parse(input),
              cx,
              routineAuthority,
            )
        : undefined,
      routineOverride: routineQuery
        ? (input, cx) =>
            routineWrites.override(
              writeToolDescriptors.routine_override.definition.inputSchema.parse(input),
              cx,
              routineAuthority,
            )
        : undefined,
      notificationMarkRead: notificationInbox
        ? async (input, cx, authority) => {
            const { id } =
              writeToolDescriptors.notification_mark_read.definition.inputSchema.parse(input);
            const fact = await notificationTransition(authority, () =>
              notificationInbox.markAsRead(id, cx.identityId),
            );
            return NotificationMarkReadOutputSchema.parse({
              id: fact.id,
              isRead: fact.isRead,
              readAt: fact.readAt,
              version: fact.version,
              updatedAt: fact.updatedAt,
            });
          }
        : undefined,
      notificationMarkUnread: notificationInbox
        ? async (input, cx, authority) => {
            const { id } =
              writeToolDescriptors.notification_mark_unread.definition.inputSchema.parse(input);
            const fact = await notificationTransition(authority, () =>
              notificationInbox.markAsUnread(id, cx.identityId),
            );
            return NotificationMarkUnreadOutputSchema.parse({
              id: fact.id,
              isRead: fact.isRead,
              readAt: fact.readAt,
              version: fact.version,
              updatedAt: fact.updatedAt,
            });
          }
        : undefined,
      notificationPreferencesUpdate: notificationInbox
        ? async (input, cx, authority) => {
            const patch =
              writeToolDescriptors.notification_preferences_update.definition.inputSchema.parse(
                input,
              );
            if (!authority.scopes.includes('notifications:write'))
              throw new GatewayReadError('FORBIDDEN');
            await context.authorize('notifications:write');
            return NotificationPreferencesOutputSchema.parse(
              projectNotificationPreferences(
                ownerResult(await notificationInbox.updatePreferences(patch, cx.identityId)),
              ),
            );
          }
        : undefined,
    };
    const registrations = collectingServer(tools);
    const readCall = createLocalReadCall(context);
    const writeCall = createLocalWriteCall(context);
    registerReadTools(
      registrations,
      {
        cursorSecret,
        // This module exposes no Goal tools. The shared registration needs a
        // port value; any Goal lookup is rejected before touching the owner.
        goals: {
          getGoal: () => Promise.reject(new GatewayReadError('FORBIDDEN')),
          searchGoalPage: () => Promise.reject(new GatewayReadError('FORBIDDEN')),
        },
        routines: routinePort,
        notifications: notificationRead,
      },
      context,
      { deadlineAt: context.deadlineAt, signal },
      readScopes,
      readCall,
    );
    registerWriteTools(
      registrations,
      writes as GatewayWritePort,
      context,
      writeScopes,
      writeAuthority,
      writeCall,
    );
    return { tools, check };
  }

  const definitions = Array.from(bind().tools, ([name, tool]) => ({
    name,
    description: tool.description,
    inputSchema: z.toJSONSchema(tool.inputSchema, { io: 'input', unrepresentable: 'any' }),
    readOnly: tool.readOnly,
  }));

  async function invoke(name: string, input: unknown, caller: T3RoutineNotificationCaller) {
    const { tools, check } = bind(caller);
    check();
    const tool = tools.get(name);
    if (!tool) throw new GatewayReadError('FORBIDDEN');
    const parsed = tool.inputSchema.safeParse(input);
    if (!parsed.success) throw new GatewayReadError('VALIDATION_ERROR');
    const result = await tool.call(parsed.data).catch((error) => {
      if (error instanceof GatewayReadError) throw error;
      throw new GatewayReadError('INTERNAL_ERROR');
    });
    check();
    if (result.isError || !result.structuredContent) {
      const code = GatewayFailureCodeSchema.safeParse(result.content[0]?.text);
      throw new Error(code.success ? code.data : 'INTERNAL_ERROR');
    }
    const output = tool.outputSchema.safeParse(result.structuredContent);
    if (!output.success) throw new GatewayReadError('INTERNAL_ERROR');
    return output.data as Record<string, unknown>;
  }

  return { definitions, invoke };
}

export type T3RoutineNotificationTools = ReturnType<typeof createT3RoutineNotificationTools>;

function collectingServer(tools: Map<string, Tool>) {
  return {
    registerTool(
      name: string,
      definition: {
        description: string;
        inputSchema: z.ZodType | z.ZodRawShape;
        outputSchema: z.ZodType | z.ZodRawShape;
        annotations?: { readOnlyHint?: boolean };
      },
      call: Tool['call'],
    ) {
      const schema = definition.inputSchema;
      const output = definition.outputSchema;
      tools.set(name, {
        outputSchema: output instanceof z.ZodType ? output : z.strictObject(output),
        description: definition.description,
        inputSchema: schema instanceof z.ZodType ? schema : z.strictObject(schema),
        readOnly: definition.annotations?.readOnlyHint === true,
        call,
      });
    },
  } as unknown as McpServer;
}

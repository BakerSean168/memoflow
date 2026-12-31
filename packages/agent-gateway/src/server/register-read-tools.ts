import { createHmac, timingSafeEqual } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { readToolDescriptors, type GatewayReadToolName } from '../read-tool-descriptors';
import {
  ExternalGoalSchema,
  GoalGetOutputSchema,
  GoalSearchOutputSchema,
  NotificationListOutputSchema,
  NotificationUnreadCountOutputSchema,
  NotificationPreferencesOutputSchema,
  TaskPlanGetOutputSchema,
  TaskPlanSearchOutputSchema,
  TaskOccurrenceGetOutputSchema,
  TaskOccurrenceListOutputSchema,
  LabelListOutputSchema,
  LabelResolveNamesOutputSchema,
  RoutineGetOutputSchema,
  RoutineListOutputSchema,
  RoutineUpcomingOutputSchema,
  NotificationGetOutputSchema,
  ScheduleGetOutputSchema,
  ScheduleListOutputSchema,
  AiAgentGetOutputSchema,
  AiAgentListOutputSchema,
  AiConversationListOutputSchema,
  AiConversationTranscriptOutputSchema,
  RelationNeighborsOutputSchema,
} from '../contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import { GoalPagePositionSchema, type GoalClientDTO } from '@memoflow/goal-contracts';
import { TaskPlanPositionSchema, TaskOccurrencePositionSchema } from '@memoflow/task-contracts';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import {
  GatewayReadError as ControlledError,
  type GoalReadPort,
  type NotificationReadPort,
  type TaskReadPort,
  type LabelReadPort,
  type RoutineReadPort,
  type ScheduleReadPort,
  type AssistantConversationReadPort,
  type AgentArchiveReadPort,
  type GatewayAiAgentEntry,
  type RelationReadPort,
  type GatewayReadBudget,
} from '../ports';
const MAX_BYTES = 256 * 1024;
export interface ReadToolCall {
  <T extends object>(
    name:
      // Local Vault owner step, not a separately advertised hosted tool.
      | 'knowledge_note_bind'
      | GatewayReadToolName
      | import('../write-tool-descriptors').GatewayWriteToolName
      | import('../assisted-tool-descriptors').GatewayAssistedToolName,
    scope:
      | 'goals:read'
      | 'tasks:read'
      | 'labels:read'
      | 'routines:read'
      | 'notifications:read'
      | 'schedules:read'
      | 'goals:write'
      | 'tasks:write'
      | 'ai:read'
      | 'routines:write'
      | 'notifications:write'
      | 'schedules:write'
      | 'relations:read'
      | 'relations:write'
      | 'knowledge:write',
    work: () => Promise<T>,
  ): Promise<{
    content: { type: 'text'; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  }>;
}
const CursorSchema = z.strictObject({
  identityId: z.string(),
  query: z.string().max(200),
  limit: z.number().int().min(1).max(100),
  order: z.literal('createdAt-desc/id-desc'),
  expiresAt: z.number().int(),
  after: GoalPagePositionSchema,
});
const TaskCursorSchema = z.strictObject({
  identityId: z.string(),
  tool: z.enum(['task_plan_search', 'task_occurrence_list']),
  binding: z.string().max(1000),
  expiresAt: z.number().int(),
  after: z.union([TaskPlanPositionSchema, TaskOccurrencePositionSchema]),
  timeZone: z.string().max(100).optional(),
  asOf: z.number().int().nonnegative().optional(),
});
const RelationCursorSchema = z.strictObject({
  identityId: z.string(),
  nodeType: z.string(),
  nodeId: z.string(),
  relationType: z.string().optional(),
  targetType: z.string().optional(),
  direction: z.string().optional(),
  limit: z.number().int().min(1).max(100),
  offset: z.number().int().min(0),
  expiresAt: z.number().int(),
});
const RoutineCursorSchema = z.strictObject({
  identityId: z.string(),
  tool: z.enum(['routine_list', 'routine_upcoming', 'notification_list', 'schedule_list']),
  binding: z.string().max(1000),
  expiresAt: z.number().int(),
  offset: z.number().int().min(0).max(499),
});
function fitPage<T>(values: readonly T[]) {
  const items = [...values];
  let truncated = false;
  while (items.length > 1 && Buffer.byteLength(JSON.stringify(items)) > MAX_BYTES - 4096) {
    items.pop();
    truncated = true;
  }
  return { items, truncated };
}

/** The AI application projection already bounds content; only codes cross this seam. */
function unwrap<T>(result: Result<T>): T {
  if (result.ok) return result.data;
  throw new ControlledError(result.error.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'INTERNAL_ERROR');
}

/** Projects exactly the six Agent archive fields; host-local configuration stays out. */
function projectAgent(agent: GatewayAiAgentEntry) {
  return {
    instanceId: agent.instanceId,
    driver: agent.driver,
    name: agent.name,
    enabled: agent.enabled,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
  };
}

function projectGoal(goal: GoalClientDTO) {
  if ((goal.keyResults?.length ?? 0) > 100) throw new ControlledError('RESPONSE_TOO_LARGE');
  return ExternalGoalSchema.parse({
    id: goal.id,
    name: goal.name,
    summary: goal.summary,
    status: goal.status,
    version: goal.version,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
    overallProgress: goal.overallProgress,
    keyResults: (goal.keyResults ?? []).map((kr) => ({
      id: kr.id,
      title: kr.title,
      progress: kr.progress,
      progressPercentage: kr.progressPercentage,
      isCompleted: kr.isCompleted,
    })),
  });
}
/** Shared native MCP definitions; each host retains authentication, deadlines and audit. */
export function registerReadTools(
  server: Pick<McpServer, 'registerTool'>,
  options: {
    cursorSecret: string;
    goals?: GoalReadPort;
    tasks?: TaskReadPort;
    labels?: LabelReadPort;
    notifications?: NotificationReadPort;
    routines?: RoutineReadPort;
    schedules?: ScheduleReadPort;
    assistantConversation?: AssistantConversationReadPort;
    agents?: AgentArchiveReadPort;
    relations?: RelationReadPort;
  },
  context: ExecutionContext,
  budget: GatewayReadBudget,
  call: ReadToolCall,
): void {
  const sign = (payload: string) =>
    createHmac('sha256', options.cursorSecret).update(payload).digest('base64url');
  function decodeCursor(cursor: string, identityId: string, query: string, limit: number) {
    try {
      const [payload, signature, extra] = cursor.split('.');
      if (!payload || !signature || extra) throw new Error('shape');
      const expected = Buffer.from(sign(payload));
      const actual = Buffer.from(signature);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
        throw new Error('signature');
      const parsed = CursorSchema.parse(
        JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')),
      );
      if (
        parsed.identityId !== identityId ||
        parsed.query !== query ||
        parsed.limit !== limit ||
        parsed.expiresAt <= Date.now()
      )
        throw new Error('binding');
      return parsed.after;
    } catch {
      throw new ControlledError('INVALID_CURSOR');
    }
  }
  function encodeTaskCursor(input: z.infer<typeof TaskCursorSchema>) {
    const payload = Buffer.from(JSON.stringify(TaskCursorSchema.parse(input))).toString(
      'base64url',
    );
    return `${payload}.${sign(payload)}`;
  }
  function decodeTaskCursor(
    cursor: string,
    identityId: string,
    tool: z.infer<typeof TaskCursorSchema>['tool'],
    binding: string,
  ) {
    try {
      const [payload, signature, extra] = cursor.split('.');
      if (!payload || !signature || extra) throw new Error('shape');
      const expected = Buffer.from(sign(payload)),
        actual = Buffer.from(signature);
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
        throw new Error('signature');
      const parsed = TaskCursorSchema.parse(
        JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')),
      );
      if (
        parsed.identityId !== identityId ||
        parsed.tool !== tool ||
        parsed.binding !== binding ||
        parsed.expiresAt <= Date.now()
      )
        throw new Error('binding');
      return parsed;
    } catch {
      throw new ControlledError('INVALID_CURSOR');
    }
  }
  function encodeRoutineCursor(input: z.infer<typeof RoutineCursorSchema>) {
    const payload = Buffer.from(JSON.stringify(RoutineCursorSchema.parse(input))).toString(
      'base64url',
    );
    return `${payload}.${sign(payload)}`;
  }
  function decodeRoutineCursor(
    cursor: string,
    identityId: string,
    tool: z.infer<typeof RoutineCursorSchema>['tool'],
    binding: string,
  ): number {
    try {
      const [payload, signature, extra] = cursor.split('.');
      if (!payload || !signature || extra) throw new Error('shape');
      const expected = Buffer.from(sign(payload));
      const actual = Buffer.from(signature);
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
        throw new Error('signature');
      const parsed = RoutineCursorSchema.parse(
        JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')),
      );
      if (
        parsed.identityId !== identityId ||
        parsed.tool !== tool ||
        parsed.binding !== binding ||
        parsed.expiresAt <= Date.now()
      )
        throw new Error('binding');
      return parsed.offset;
    } catch {
      throw new ControlledError('INVALID_CURSOR');
    }
  }
  function encodeRelationCursor(input: z.infer<typeof RelationCursorSchema>) {
    const payload = Buffer.from(JSON.stringify(RelationCursorSchema.parse(input))).toString(
      'base64url',
    );
    return `${payload}.${sign(payload)}`;
  }
  function decodeRelationCursor(
    cursor: string,
    identityId: string,
    node: { type: string; id: string },
    relationType?: string,
    targetType?: string,
    direction?: string,
    limit?: number,
  ) {
    try {
      const [payload, signature, extra] = cursor.split('.');
      if (!payload || !signature || extra) throw new Error('shape');
      const expected = Buffer.from(sign(payload)),
        actual = Buffer.from(signature);
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
        throw new Error('signature');
      const parsed = RelationCursorSchema.parse(
        JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')),
      );
      if (
        parsed.identityId !== identityId ||
        parsed.nodeType !== node.type ||
        parsed.nodeId !== node.id ||
        parsed.relationType !== (relationType ?? undefined) ||
        parsed.targetType !== (targetType ?? undefined) ||
        parsed.direction !== (direction ?? undefined) ||
        (limit !== undefined && parsed.limit !== limit) ||
        parsed.expiresAt <= Date.now()
      )
        throw new Error('binding');
      return parsed.offset;
    } catch {
      throw new ControlledError('INVALID_CURSOR');
    }
  }
  if (options.goals) {
    const goals = options.goals;
    server.registerTool('goal_get', readToolDescriptors.goal_get.definition, ({ id }) =>
      call('goal_get', readToolDescriptors.goal_get.requiredScope, async () => {
        const goal = await goals.getGoal(id, context, budget);
        if (!goal) throw new ControlledError('NOT_FOUND');
        return GoalGetOutputSchema.parse({ goal: projectGoal(goal) });
      }),
    );
    server.registerTool(
      'goal_search',
      readToolDescriptors.goal_search.definition,
      ({ query, limit, cursor }) =>
        call('goal_search', readToolDescriptors.goal_search.requiredScope, async () => {
          const after = cursor ? decodeCursor(cursor, context.identityId, query, limit) : undefined;
          const page = await goals.searchGoalPage(
            { query, limit, ...(after ? { after } : {}) },
            context,
            budget,
          );
          const { items, truncated } = fitPage(page.items.map(projectGoal));
          const hasMore = page.hasMore || truncated;
          const last = page.items[items.length - 1];
          let nextCursor: string | null = null;
          if (hasMore && last) {
            const payload = Buffer.from(
              JSON.stringify(
                CursorSchema.parse({
                  identityId: context.identityId,
                  query,
                  limit,
                  order: 'createdAt-desc/id-desc',
                  expiresAt: Date.now() + 86400000,
                  after: { createdAt: last.createdAt, id: last.id },
                }),
              ),
            ).toString('base64url');
            nextCursor = `${payload}.${sign(payload)}`;
          }
          return GoalSearchOutputSchema.parse({
            items,
            hasMore,
            ...(truncated ? { truncated: 'response-budget' as const } : {}),
            nextCursor,
          });
        }),
    );
  }
  if (options.tasks) {
    const tasks = options.tasks;
    server.registerTool('task_plan_get', readToolDescriptors.task_plan_get.definition, ({ id }) =>
      call('task_plan_get', readToolDescriptors.task_plan_get.requiredScope, async () => {
        const plan = await tasks.getTaskPlan(id, context, budget);
        if (!plan) throw new ControlledError('NOT_FOUND');
        return TaskPlanGetOutputSchema.parse({ plan });
      }),
    );
    server.registerTool(
      'task_plan_search',
      readToolDescriptors.task_plan_search.definition,
      ({ query, limit, cursor }) =>
        call('task_plan_search', readToolDescriptors.task_plan_search.requiredScope, async () => {
          const binding = JSON.stringify({ query, limit });
          const decoded = cursor
            ? decodeTaskCursor(cursor, context.identityId, 'task_plan_search', binding)
            : undefined;
          const page = await tasks.searchTaskPlans(
            {
              query,
              limit,
              ...(decoded ? { after: TaskPlanPositionSchema.parse(decoded.after) } : {}),
            },
            context,
            budget,
          );
          const { items, truncated } = fitPage(page.items);
          const hasMore = page.hasMore || truncated;
          const last = items[items.length - 1];
          const nextCursor =
            hasMore && last
              ? encodeTaskCursor({
                  tool: 'task_plan_search',
                  binding,
                  identityId: context.identityId,
                  after: { createdAt: last.createdAt, id: last.id },
                  expiresAt: Date.now() + 86400000,
                })
              : null;
          return TaskPlanSearchOutputSchema.parse({
            items,
            hasMore,
            nextCursor,
            ...(truncated ? { truncated: 'response-budget' } : {}),
          });
        }),
    );
    server.registerTool(
      'task_occurrence_get',
      readToolDescriptors.task_occurrence_get.definition,
      ({ id }) =>
        call(
          'task_occurrence_get',
          readToolDescriptors.task_occurrence_get.requiredScope,
          async () => {
            const occurrence = await tasks.getTaskOccurrence(id, context, budget);
            if (!occurrence) throw new ControlledError('NOT_FOUND');
            return TaskOccurrenceGetOutputSchema.parse({ occurrence });
          },
        ),
    );
    server.registerTool(
      'task_occurrence_list',
      readToolDescriptors.task_occurrence_list.definition,
      ({ startDate, endDate, includeOverdueOpen, limit, cursor }) =>
        call(
          'task_occurrence_list',
          readToolDescriptors.task_occurrence_list.requiredScope,
          async () => {
            const binding = JSON.stringify({
              startDate,
              endDate,
              includeOverdueOpen,
              limit,
            });
            const decoded = cursor
              ? decodeTaskCursor(cursor, context.identityId, 'task_occurrence_list', binding)
              : undefined;
            if (decoded && (!decoded.timeZone || decoded.asOf === undefined))
              throw new ControlledError('INVALID_CURSOR');
            const page = await tasks.listTaskOccurrences(
              {
                startDate,
                endDate,
                includeOverdueOpen,
                limit,
                ...(decoded
                  ? {
                      after: TaskOccurrencePositionSchema.parse(decoded.after),
                      timeZone: decoded.timeZone,
                      asOf: decoded.asOf,
                    }
                  : {}),
              },
              context,
              budget,
            );
            const { items, truncated } = fitPage(page.items);
            const hasMore = page.hasMore || truncated;
            const last = items[items.length - 1];
            const nextCursor =
              hasMore && last
                ? encodeTaskCursor({
                    tool: 'task_occurrence_list',
                    binding,
                    identityId: context.identityId,
                    after: { scheduleDate: last.scheduleSnapshot.date, id: last.id },
                    timeZone: page.timeZone,
                    asOf: page.asOf,
                    expiresAt: Date.now() + 86400000,
                  })
                : null;
            return TaskOccurrenceListOutputSchema.parse({
              items,
              hasMore,
              nextCursor,
              timeZone: page.timeZone,
              asOf: page.asOf,
              ...(truncated ? { truncated: 'response-budget' } : {}),
            });
          },
        ),
    );
  }
  if (options.routines) {
    const routines = options.routines;
    server.registerTool('routine_get', readToolDescriptors.routine_get.definition, ({ id }) =>
      call('routine_get', readToolDescriptors.routine_get.requiredScope, async () => {
        const snapshot = await routines.getConfigurationSnapshot(context.identityId, budget);
        const routine = snapshot.definitions.find((definition) => definition.id === id);
        if (!routine) throw new ControlledError('NOT_FOUND');
        return RoutineGetOutputSchema.parse({ routine });
      }),
    );
    server.registerTool(
      'routine_list',
      readToolDescriptors.routine_list.definition,
      ({ query, limit, cursor }) =>
        call('routine_list', readToolDescriptors.routine_list.requiredScope, async () => {
          const binding = JSON.stringify({ query, limit });
          const offset = cursor
            ? decodeRoutineCursor(cursor, context.identityId, 'routine_list', binding)
            : 0;
          const snapshot = await routines.getConfigurationSnapshot(context.identityId, budget);
          const needle = query.toLocaleLowerCase();
          const definitions = snapshot.definitions
            .filter(
              (definition) =>
                !needle ||
                definition.name.toLocaleLowerCase().includes(needle) ||
                (definition.description ?? '').toLocaleLowerCase().includes(needle),
            )
            .sort(
              (left, right) =>
                right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
            );
          const { items, truncated } = fitPage(definitions.slice(offset, offset + limit));
          const hasMore = definitions.length > offset + items.length;
          const nextCursor = hasMore
            ? encodeRoutineCursor({
                tool: 'routine_list',
                binding,
                identityId: context.identityId,
                offset: offset + items.length,
                expiresAt: Date.now() + 86400000,
              })
            : null;
          return RoutineListOutputSchema.parse({
            items,
            hasMore,
            nextCursor,
            ...(truncated ? { truncated: 'response-budget' as const } : {}),
          });
        }),
    );
    server.registerTool(
      'routine_upcoming',
      readToolDescriptors.routine_upcoming.definition,
      ({ start, end, includeElapsed, limit, cursor }) =>
        call('routine_upcoming', readToolDescriptors.routine_upcoming.requiredScope, async () => {
          const binding = JSON.stringify({ start, end, includeElapsed, limit });
          const offset = cursor
            ? decodeRoutineCursor(cursor, context.identityId, 'routine_upcoming', binding)
            : 0;
          if (offset + limit > 500) throw new ControlledError('INVALID_CURSOR');
          const response = await routines.getUpcomingOccurrences(
            context.identityId,
            {
              start,
              end,
              includeElapsed,
              limit: Math.min(500, offset + limit + 1),
            },
            budget,
          );
          const page = response.occurrences
            .slice(offset, offset + limit)
            .map(({ identityId: _identityId, ...occurrence }) => occurrence);
          const { items, truncated } = fitPage(page);
          const hasMore = response.occurrences.length > offset + items.length;
          const nextCursor = hasMore
            ? encodeRoutineCursor({
                tool: 'routine_upcoming',
                binding,
                identityId: context.identityId,
                offset: offset + items.length,
                expiresAt: Date.now() + 86400000,
              })
            : null;
          return RoutineUpcomingOutputSchema.parse({
            items,
            hasMore,
            nextCursor,
            ...(truncated ? { truncated: 'response-budget' as const } : {}),
          });
        }),
    );
  }
  if (options.notifications) {
    const notifications = options.notifications;
    server.registerTool(
      'notification_get',
      readToolDescriptors.notification_get.definition,
      ({ id }) =>
        call('notification_get', readToolDescriptors.notification_get.requiredScope, async () => {
          const notification = await notifications.getNotification(id, context, budget);
          if (!notification) throw new ControlledError('NOT_FOUND');
          return NotificationGetOutputSchema.parse({ notification });
        }),
    );
    server.registerTool(
      'notification_list',
      readToolDescriptors.notification_list.definition,
      (input) =>
        call('notification_list', readToolDescriptors.notification_list.requiredScope, async () => {
          const page = await notifications.listNotifications(
            {
              archiveState: input.archiveState,
              page: input.page,
              limit: input.limit,
              ...(input.isRead !== undefined ? { isRead: input.isRead } : {}),
              ...(input.category ? { category: input.category } : {}),
              ...(input.type ? { type: input.type } : {}),
              ...(input.keyword ? { keyword: input.keyword } : {}),
            },
            context,
            budget,
          );
          const { items, truncated } = fitPage(page.items);
          return NotificationListOutputSchema.parse({
            items,
            total: page.total,
            page: page.page,
            pageSize: page.pageSize,
            hasMore: page.hasMore || truncated,
            ...(truncated ? { truncated: 'response-budget' as const } : {}),
          });
        }),
    );
    server.registerTool(
      'notification_unread_count',
      readToolDescriptors.notification_unread_count.definition,
      () =>
        call(
          'notification_unread_count',
          readToolDescriptors.notification_unread_count.requiredScope,
          async () =>
            NotificationUnreadCountOutputSchema.parse({
              count: await notifications.getUnreadCount(context, budget),
            }),
        ),
    );
    server.registerTool(
      'notification_preferences_get',
      readToolDescriptors.notification_preferences_get.definition,
      () =>
        call(
          'notification_preferences_get',
          readToolDescriptors.notification_preferences_get.requiredScope,
          async () =>
            NotificationPreferencesOutputSchema.parse(
              await notifications.getPreferences(context, budget),
            ),
        ),
    );
  }
  if (options.schedules) {
    const schedules = options.schedules;
    server.registerTool('schedule_get', readToolDescriptors.schedule_get.definition, ({ id }) =>
      call('schedule_get', readToolDescriptors.schedule_get.requiredScope, async () => {
        const schedule = await schedules.getSchedule(id, context, budget);
        if (!schedule) throw new ControlledError('NOT_FOUND');
        return ScheduleGetOutputSchema.parse({ schedule });
      }),
    );
    server.registerTool(
      'schedule_list',
      readToolDescriptors.schedule_list.definition,
      ({ startTime, endTime, limit, cursor }) =>
        call('schedule_list', readToolDescriptors.schedule_list.requiredScope, async () => {
          const binding = JSON.stringify({ startTime, endTime, limit });
          const offset = cursor
            ? decodeRoutineCursor(cursor, context.identityId, 'schedule_list', binding)
            : 0;
          if (offset + limit > 500) throw new ControlledError('INVALID_CURSOR');
          const result = await schedules.listSchedules(
            { startTime, endTime, limit, offset },
            context,
            budget,
          );
          const { items, truncated } = fitPage(result.items);
          const hasMore = result.hasMore || truncated;
          const nextCursor = hasMore
            ? encodeRoutineCursor({
                tool: 'schedule_list',
                binding,
                identityId: context.identityId,
                offset: offset + items.length,
                expiresAt: Date.now() + 86400000,
              })
            : null;
          return ScheduleListOutputSchema.parse({
            items,
            hasMore,
            nextCursor,
            ...(truncated ? { truncated: 'response-budget' as const } : {}),
          });
        }),
    );
  }
  if (options.assistantConversation) {
    const conversations = options.assistantConversation;
    server.registerTool(
      'ai_conversation_list',
      readToolDescriptors.ai_conversation_list.definition,
      ({ page, pageSize, status }) =>
        call(
          'ai_conversation_list',
          readToolDescriptors.ai_conversation_list.requiredScope,
          async () =>
            AiConversationListOutputSchema.parse(
              unwrap(
                await conversations.listConversations(context, {
                  page,
                  pageSize,
                  ...(status ? { status } : {}),
                }),
              ),
            ),
        ),
    );
    server.registerTool(
      'ai_conversation_get',
      readToolDescriptors.ai_conversation_get.definition,
      ({ id }) =>
        call(
          'ai_conversation_get',
          readToolDescriptors.ai_conversation_get.requiredScope,
          async () =>
            AiConversationTranscriptOutputSchema.parse(
              unwrap(await conversations.readConversation(context, id)),
            ),
        ),
    );
    server.registerTool(
      'ai_conversation_transcript',
      readToolDescriptors.ai_conversation_transcript.definition,
      ({ id, page, pageSize }) =>
        call(
          'ai_conversation_transcript',
          readToolDescriptors.ai_conversation_transcript.requiredScope,
          async () =>
            AiConversationTranscriptOutputSchema.parse(
              unwrap(await conversations.readConversation(context, id, { page, pageSize })),
            ),
        ),
    );
  }
  if (options.agents) {
    const agents = options.agents;
    server.registerTool(
      'ai_agent_list',
      readToolDescriptors.ai_agent_list.definition,
      ({ limit }) =>
        call('ai_agent_list', readToolDescriptors.ai_agent_list.requiredScope, async () => {
          const owned = await agents.list(context);
          const items = owned.slice(0, limit).map(projectAgent);
          return AiAgentListOutputSchema.parse({
            agents: items,
            ...(owned.length > items.length ? { truncated: 'archive-limit' as const } : {}),
          });
        }),
    );
    server.registerTool(
      'ai_agent_get',
      readToolDescriptors.ai_agent_get.definition,
      ({ instanceId }) =>
        call('ai_agent_get', readToolDescriptors.ai_agent_get.requiredScope, async () => {
          const agent = await agents.get(instanceId, context);
          if (!agent) throw new ControlledError('NOT_FOUND');
          return AiAgentGetOutputSchema.parse({ agent: projectAgent(agent) });
        }),
    );
  }
  if (options.labels) {
    server.registerTool(
      'label_list',
      readToolDescriptors.label_list.definition,
      ({ search, limit }) =>
        call('label_list', readToolDescriptors.label_list.requiredScope, async () => {
          const items = await options.labels!.list({ search, limit }, context, budget);
          const { items: fitted } = fitPage(items);
          return LabelListOutputSchema.parse({
            items: fitted,
          });
        }),
    );
    server.registerTool(
      'label_resolve_names',
      readToolDescriptors.label_resolve_names.definition,
      ({ names }) =>
        call(
          'label_resolve_names',
          readToolDescriptors.label_resolve_names.requiredScope,
          async () => {
            const items = await options.labels!.resolveNames(names ?? [], context, budget);
            const { items: fitted } = fitPage(items);
            return LabelResolveNamesOutputSchema.parse({
              items: fitted,
            });
          },
        ),
    );
  }
  if (options.relations) {
    const relations = options.relations;
    server.registerTool(
      'relation_neighbors',
      readToolDescriptors.relation_neighbors.definition,
      ({ node, relationType, targetType, direction, limit, cursor }) =>
        call(
          'relation_neighbors',
          readToolDescriptors.relation_neighbors.requiredScope,
          async () => {
            const offset = cursor
              ? decodeRelationCursor(
                  cursor,
                  context.identityId,
                  node,
                  relationType,
                  targetType,
                  direction,
                  limit,
                )
              : 0;
            const page = await relations.getNeighbors(
              {
                node,
                relationType,
                targetType,
                direction,
                limit,
                offset,
              },
              context,
              budget,
            );
            const { items, truncated } = fitPage(page.items);
            const hasMore = page.hasMore || truncated;
            const nextCursor = hasMore
              ? encodeRelationCursor({
                  identityId: context.identityId,
                  nodeType: node.type,
                  nodeId: node.id,
                  relationType,
                  targetType,
                  direction,
                  limit,
                  offset: offset + items.length,
                  expiresAt: Date.now() + 86400000,
                })
              : null;
            return RelationNeighborsOutputSchema.parse({
              items,
              hasMore,
              nextCursor,
              ...(truncated ? { truncated: 'response-budget' as const } : {}),
            });
          },
        ),
    );
  }
}

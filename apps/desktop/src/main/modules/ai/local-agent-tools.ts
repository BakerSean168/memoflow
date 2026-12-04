import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { RelationVisibilityChecker } from '@memoflow/agent-gateway';
import { z } from 'zod';
import { createHash, randomBytes } from 'node:crypto';
import {
  LocalAgentToolBridge,
  LocalAgentRepository,
  LocalMcpClientRepository,
  LocalGatewayAuditRepository,
  LocalConversationExternalReadSource,
  createAssistantConversationExternalReadPort,
  registerLocalConversationReadTools,
  LocalKnowledgeDraftRepository,
  LocalKnowledgeDraftService,
  PermissionLocalRepository,
  permissionOperationForTool,
  goalPanelSubmitOperationId,
  type IKnowledgeNotePersistencePort,
  type IKnowledgeNoteWritePort,
  type LocalToolContext,
  type PlatformContextService,
} from '@memoflow/ai';
import type { IKnowledgeSourcePort, KnowledgeSourceNote } from '@memoflow/ai/ports';
import {
  KnowledgeDocumentIdSchema,
  KnowledgeDocumentIdWireSchema,
} from '@memoflow/repository-contracts';
import {
  createTaskPowerSyncReadQueries,
  createTaskPowerSyncAgentMutations,
  TaskAgentMutationError,
} from '@memoflow/task';
import type { UserTimeContextPort } from '@memoflow/time';
import {
  createGoalPowerSyncMeasurementReader,
  createGoalPowerSyncAgentMutations,
  GoalAgentMutationError,
  createGoalPowerSyncPageQuery,
} from '@memoflow/goal';
import {
  createRoutinePowerSyncAgentMutations,
  createRoutinePowerSyncRepositories,
  RoutineAgentMutationError,
} from '@memoflow/routine';
import {
  createRoutineConfigurationQueryService,
  createInMemoryRoutineRuntimeContextStore,
  type RoutineConfigurationQueryPort,
} from '@memoflow/routine/routine-runtime';
import {
  GatewayFailureCodeSchema,
  GatewayGoalCreateSchema,
  GatewayGoalUpdateSchema,
  GatewayKeyResultCreateSchema,
  GatewayKeyResultUpdateSchema,
  GatewayReadError,
  GatewayTaskCreateSchema,
  GatewayTaskUpdateSchema,
  GatewayTaskCompleteSchema,
  GatewayRoutineCreateSchema,
  GatewayRoutineUpdateSchema,
  GatewayRoutineDeleteSchema,
  GatewayRoutinePauseSchema,
  GatewayRoutineOverrideSchema,
  NotificationMarkReadInputSchema,
  NotificationMarkReadOutputSchema,
  NotificationMarkUnreadInputSchema,
  NotificationMarkUnreadOutputSchema,
  NotificationPreferencesInputSchema,
  NotificationPreferencesOutputSchema,
  ScheduleCreateInputSchema,
  ScheduleUpdateInputSchema,
  ScheduleRescheduleInputSchema,
  ScheduleDeleteInputSchema,
  ScheduleWriteReceiptSchema,
  ScheduleRescheduleReceiptSchema,
  ScheduleDeleteReceiptSchema,
  projectNotificationFact,
  projectNotificationPreferences,
  type GatewayWriteAuthority,
  type GatewayWritePort,
  type RoutineReadPort,
  type NotificationReadPort,
  type ScheduleReadPort,
  type GoalReadPort,
  type TaskReadPort,
  type LabelReadPort,
  type AgentArchiveReadPort,
} from '@memoflow/agent-gateway';
import type { NotificationInboxPort } from '@memoflow/notification';
import type { ScheduleEventApplicationPort } from '@memoflow/schedule';
import {
  createRelationNeighborsReader,
  isRelationNodeVisible,
  registerReadTools,
  registerWriteTools,
  registerWorkflowGuides,
  registerGoalPlanTools,
  type ReadToolCall,
} from '@memoflow/agent-gateway/server';
import type { KnowledgeDocumentRefResolver, RelationService } from '@memoflow/relation';
import {
  BindGoalKnowledgeNoteReqSchema,
  CreateRelationReqSchema,
} from '@memoflow/relation-contracts';
import type { BindGoalKnowledgeNoteService } from '../relation/bind-goal-knowledge-note';
import type { SubjectRef } from '@memoflow/relation-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import {
  assertGoalDirectWriteAllowed,
  assertGoalIntentCanCommit,
  GoalIntentCommitBlockedError,
  GoalPanelPatchCommandSchema,
  GoalPanelAddKeyResultCommandSchema,
  GoalPanelRemoveKeyResultCommandSchema,
  GoalPanelFocusCommandSchema,
  GoalPanelSubmitCommandSchema,
  KnowledgeContextSourceSchema,
  KnowledgeDraftCreateInputSchema,
  KnowledgeDraftUpdateInputSchema,
  KnowledgeDraftGetInputSchema,
  KnowledgeDraftDeliverInputSchema,
  KnowledgeDraftOutputSchema,
  KnowledgeDraftGetOutputSchema,
  KnowledgeDraftDeliverReceiptSchema,
  type GoalPanelCommand,
} from '@memoflow/ai-contracts';
import { registerGoalPanelPresentation } from './present-goal-panel';
import type { IDesktopNativePanelBridge } from './desktop-native-panel-bridge';
import { IdentityId } from '@memoflow/utils/domain';

import type { PluginToolRegistry } from '../../plugins/plugin-tool-registry';
import { registerContextTools } from '../../plugins/plugin-mcp-aggregation';

export interface DesktopLocalAgentToolsDomains {
  readonly bindKnowledgeNote?: Pick<BindGoalKnowledgeNoteService, 'bind' | 'ensureIdentity'>;
  readonly pluginTools?: PluginToolRegistry;
  /** Host-owned context read seam; joined into the one MemoFlow MCP server. */
  readonly context?: {
    readonly service: PlatformContextService;
    readonly readableDatasets: () => readonly string[];
  };
  readonly routineQuery?: RoutineConfigurationQueryPort;
  readonly notifications?: NotificationReadPort | NotificationInboxPort;
  readonly schedules?: ScheduleReadPort | ScheduleEventApplicationPort;
  readonly labels?: LabelReadPort;
  readonly agents?: AgentArchiveReadPort;
  readonly relations?: {
    readonly service: Pick<RelationService, 'forward' | 'reverse' | 'add' | 'removeExact'>;
    readonly knowledge?: KnowledgeDocumentRefResolver;
  };
  /** Canonical confirmed-note write port; absent means drafts are unavailable. */
  readonly knowledgeNotes?: IKnowledgeNotePersistencePort;
  /** Direct native write port; never advertised to external MCP clients. */
  readonly knowledgeNoteWrites?: IKnowledgeNoteWritePort;
}

function isNotificationInbox(
  port: NotificationReadPort | NotificationInboxPort,
): port is NotificationInboxPort {
  return 'createNotification' in port && 'markAsRead' in port && 'updatePreferences' in port;
}

function bindNotificationReadPort(
  port: NotificationReadPort | NotificationInboxPort,
): NotificationReadPort {
  if ('getUnreadCount' in port && 'listNotifications' in port && !('createNotification' in port)) {
    return port as NotificationReadPort;
  }
  const inbox = port as NotificationInboxPort;
  return {
    async getNotification(id, cx) {
      const res = await inbox.getNotification(id, cx.identityId);
      if (!res.ok || !res.data) return null;
      return projectNotificationFact(res.data);
    },
    async listNotifications(query, cx) {
      const res = await inbox.listNotifications({
        ...query,
        identityId: cx.identityId,
      });
      if (!res.ok || !res.data)
        return {
          items: [],
          total: 0,
          page: 1,
          pageSize: query.limit,
          hasMore: false,
        };
      const data = res.data as Record<string, unknown>;
      const list = (
        Array.isArray(data) ? data : ((data.notifications ?? data.items ?? []) as unknown[])
      ) as unknown[];
      const pageSize = typeof data.pageSize === 'number' ? data.pageSize : query.limit;
      const page = typeof data.page === 'number' ? data.page : query.page;
      const total = typeof data.total === 'number' ? data.total : list.length;
      return {
        items: list.map(projectNotificationFact),
        total,
        page,
        pageSize,
        hasMore: typeof data.hasMore === 'boolean' ? data.hasMore : total > page * pageSize,
      };
    },
    async getUnreadCount(cx) {
      const res = await inbox.getUnreadCount(cx.identityId);
      if (!res.ok) return 0;
      const data = res.data as unknown;
      return typeof data === 'number'
        ? data
        : typeof (data as { count?: number })?.count === 'number'
          ? (data as { count: number }).count
          : typeof (data as { unreadCount?: number })?.unreadCount === 'number'
            ? (data as { unreadCount: number }).unreadCount
            : 0;
    },
    async getPreferences(cx) {
      return projectNotificationPreferences(ownerResult(await inbox.getPreferences(cx.identityId)));
    },
  };
}

function bindScheduleReadPort(
  port: ScheduleReadPort | ScheduleEventApplicationPort,
): ScheduleReadPort {
  if ('getSchedule' in port && 'listSchedules' in port) {
    return port as ScheduleReadPort;
  }
  const api = port as ScheduleEventApplicationPort;
  return {
    async getSchedule(id, cx) {
      const res = await api.getEvent(id, cx);
      if (!res.ok || !res.data) return null;
      const row = res.data as Record<string, unknown>;
      return {
        id: String(row.id),
        title: String(row.title ?? row.name ?? ''),
        description: (row.description as string | undefined) ?? undefined,
        range: row.range as import('@memoflow/schedule-contracts').CalendarEntryRange,
        location: (row.location as string | undefined) ?? undefined,
        attendees: (row.attendees as string[] | undefined) ?? undefined,
        version: typeof row.version === 'number' ? row.version : 1,
        createdAt: (row.createdAt as string | number) ?? Date.now(),
        updatedAt: (row.updatedAt as string | number) ?? Date.now(),
      };
    },
    async listSchedules(query, cx) {
      const res = await api.listEvents(
        {
          identityId: IdentityId.of(cx.identityId),
          startTime: query.startTime,
          endTime: query.endTime,
        },
        cx,
      );
      if (!res.ok || !res.data) return { items: [], hasMore: false };
      const list = (
        Array.isArray(res.data)
          ? res.data
          : (((res.data as Record<string, unknown>).items ?? []) as unknown[])
      ) as Record<string, unknown>[];
      const offset = query.offset ?? 0;
      const sliced = list.slice(offset, offset + query.limit);
      const items = sliced.map((row) => ({
        id: String(row.id),
        title: String(row.title ?? row.name ?? ''),
        description: (row.description as string | undefined) ?? undefined,
        range: row.range as import('@memoflow/schedule-contracts').CalendarEntryRange,
        location: (row.location as string | undefined) ?? undefined,
        attendees: (row.attendees as string[] | undefined) ?? undefined,
        version: typeof row.version === 'number' ? row.version : 1,
        createdAt: (row.createdAt as string | number) ?? Date.now(),
        updatedAt: (row.updatedAt as string | number) ?? Date.now(),
      }));
      return {
        items,
        hasMore: list.length > offset + items.length,
      };
    },
  };
}

function ownerResult<T>(result: Result<T>): T {
  if (result.ok) return result.data;
  const parsed = GatewayFailureCodeSchema.safeParse(result.error.code);
  throw new GatewayReadError(parsed.success ? parsed.data : 'INTERNAL_ERROR');
}

/** Deterministic, UUID-shaped document identity so a retried tool call is stable. */
function deterministicKnowledgeDocumentId(key: string): string {
  const hex = createHash('sha256').update(key).digest('hex').slice(0, 32);
  return `kdoc_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
/** Native-session authentication stays local; owner tool contracts match hosted MCP. */
export function createDesktopLocalAgentTools(
  db: IElectronDatabase,
  store: LocalAgentRepository,
  isActive: () => boolean,
  time: UserTimeContextPort,
  knowledge?: IKnowledgeSourcePort,
  panelBridge?: IDesktopNativePanelBridge,
  mcp?: { clients: LocalMcpClientRepository; discoveryPath?: string },
  domains?: DesktopLocalAgentToolsDomains,
) {
  const tasks = createTaskPowerSyncReadQueries(db, time);
  const goals = createGoalPowerSyncPageQuery(db);
  const goalReadPort: GoalReadPort = {
    async getGoal(id, cx, budget) {
      return ownerResult(await goals.getGoal(cx.identityId, id, budget));
    },
    async searchGoalPage(query, cx, budget) {
      return ownerResult(await goals.searchGoalPage(cx.identityId, query, budget));
    },
  };
  const taskReadPort: TaskReadPort = {
    async getTaskPlan(id, cx, budget) {
      return ownerResult(await tasks.getTaskPlan(cx.identityId, id, budget));
    },
    async searchTaskPlans(query, cx, budget) {
      return ownerResult(await tasks.searchTaskPlans(cx.identityId, query, budget));
    },
    async getTaskOccurrence(id, cx, budget) {
      return ownerResult(await tasks.getTaskOccurrence(cx.identityId, id, budget));
    },
    async listTaskOccurrences(query, cx, budget) {
      return ownerResult(await tasks.listTaskOccurrences(cx.identityId, query, budget));
    },
  };
  // Relation visibility reuses the same owner read ports as the tool surface,
  // so an edge is only returned when both ends are readable by this identity.
  const relationVisibility: RelationVisibilityChecker = {
    goal: async (id, cx, budget) => (await goalReadPort.getGoal(id, cx, budget)) !== null,
    task: async (id, cx, budget) => (await taskReadPort.getTaskPlan(id, cx, budget)) !== null,
    note: domains?.relations?.knowledge
      ? async (id, identityId) => {
          const documentId = KnowledgeDocumentIdSchema.safeParse(id);
          if (!documentId.success) return false;
          return (
            (await domains.relations!.knowledge!.resolve(identityId, documentId.data)) !== null
          );
        }
      : undefined,
  };
  const relationReadPort = domains?.relations
    ? createRelationNeighborsReader({
        relations: {
          forward: (identityId, node) =>
            domains.relations!.service.forward(identityId, node as SubjectRef),
          reverse: (identityId, node) =>
            domains.relations!.service.reverse(identityId, node as SubjectRef),
        },
        visibility: relationVisibility,
      })
    : undefined;
  const knowledgeDrafts = domains?.knowledgeNotes
    ? new LocalKnowledgeDraftService(new LocalKnowledgeDraftRepository(db), domains.knowledgeNotes)
    : undefined;
  const goalWrites = createGoalPowerSyncAgentMutations(db);
  const taskWrites = createTaskPowerSyncAgentMutations(
    db,
    time,
    createGoalPowerSyncMeasurementReader,
  );
  const routineWrites = createRoutinePowerSyncAgentMutations(db);
  const routineRepos = createRoutinePowerSyncRepositories(db);
  const defaultRoutineQuery = createRoutineConfigurationQueryService({
    occurrenceTruthStore: routineRepos.routineOccurrenceTruthStore,
    routineProfileStore: routineRepos.routineProfileStore,
    routinePreferencesStore: routineRepos.routinePreferencesStore,
    runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
    temporaryOverrideStore: routineRepos.routineTemporaryOverrideStore,
    localRuntimeAvailable: true,
  });
  const routineQuery = domains?.routineQuery ?? defaultRoutineQuery;
  const routineReads: RoutineReadPort = {
    getConfigurationSnapshot: (identityId) => routineQuery.getConfigurationSnapshot(identityId),
    getUpcomingOccurrences: (identityId, query) =>
      routineQuery.getUpcomingOccurrences(identityId, query),
  };
  const notificationReadPort = domains?.notifications
    ? bindNotificationReadPort(domains.notifications)
    : undefined;
  const notificationInbox =
    domains?.notifications && isNotificationInbox(domains.notifications)
      ? domains.notifications
      : undefined;
  const scheduleReadPort = domains?.schedules ? bindScheduleReadPort(domains.schedules) : undefined;
  // Calendar writes need the owner command seam; a read-only binding cannot
  // silently gain write methods.
  const scheduleEventApi =
    domains?.schedules && 'createEvent' in domains.schedules
      ? (domains.schedules as ScheduleEventApplicationPort)
      : undefined;
  const cursorSecret = randomBytes(32).toString('base64url');
  const assistantConversations = createAssistantConversationExternalReadPort(
    new LocalConversationExternalReadSource(db),
  );
  return new LocalAgentToolBridge({
    store,
    permissions: new PermissionLocalRepository(db),
    isActive,
    clients: mcp?.clients,
    audit: new LocalGatewayAuditRepository(db),
    discoveryPath: mcp?.discoveryPath,
    onRevokeGrant(grantInput) {
      panelBridge?.releaseAllForRun?.(grantInput.conversationId, grantInput.runId);
    },
    async registerTools(server, context: LocalToolContext) {
      domains?.pluginTools?.registerTools(server, context);
      if (domains?.context) {
        registerContextTools(
          server,
          context,
          domains.context.service,
          domains.context.readableDatasets,
        );
      }
      await registerWorkflowGuides(server);
      // External agents use the same versioned owner form and authorized submit path.
      const panels = panelBridge;
      if (panelBridge) registerGoalPanelPresentation(server, panelBridge, context);
      if (knowledge) {
        const reference = z.object({
          documentId: KnowledgeDocumentIdWireSchema.nullable(),
          referenceTool: z.literal('knowledge_note_bind'),
          source: KnowledgeContextSourceSchema,
          url: z.string().max(16 * 1024),
          spaceId: z.string(),
          path: z.string(),
          title: z.string(),
          excerpt: z.string(),
          contentHash: z.string(),
        });
        function project(note: KnowledgeSourceNote) {
          if (note.identityId !== context.identityId) throw new GatewayReadError('FORBIDDEN');
          return reference.parse({
            documentId: note.knowledgeDocumentId,
            referenceTool: 'knowledge_note_bind',
            url: note.knowledgeDocumentId
              ? `/repository?note=${note.knowledgeDocumentId}`
              : `/repository?notePath=${encodeURIComponent(note.sourcePath)}&sourceBindingId=${encodeURIComponent(note.repositoryId)}`,
            source: {
              kind: 'local_vault',
              bindingId: note.repositoryId,
              relativePath: note.sourcePath,
              contentHash: note.sourceContentHash,
            },
            spaceId: note.knowledgeSpaceId,
            path: note.sourcePath,
            title: note.title ?? note.sourcePath,
            excerpt: note.content.slice(0, 2000),
            contentHash: note.sourceContentHash,
          });
        }
        async function read(toolName: string, work: () => Promise<Record<string, unknown>>) {
          try {
            const operationId = permissionOperationForTool(toolName)?.id ?? toolName;
            const result = await context.executeAuthorized(operationId, toolName, async () => {
              await context.authorize('knowledge:read');
              const value = await context.track(work);
              await context.authorize('knowledge:read');
              if (Buffer.byteLength(JSON.stringify(value)) > 120 * 1024)
                throw new GatewayReadError('RESPONSE_TOO_LARGE');
              return value;
            });
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(result) }],
              structuredContent: result,
            };
          } catch (error) {
            const rawCode = error instanceof Error && 'code' in error ? error.code : undefined;
            const parsedCode = GatewayFailureCodeSchema.safeParse(rawCode);
            const code =
              rawCode === 'LOCAL_AGENT_PERMISSION_DENIED'
                ? 'PERMISSION_DENIED'
                : parsedCode.success
                  ? parsedCode.data
                  : 'UNAVAILABLE';
            return {
              isError: true,
              content: [{ type: 'text' as const, text: code }],
              structuredContent: { error: { code } },
            };
          }
        }
        const annotations = {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        };
        server.registerTool(
          'knowledge_search',
          {
            description:
              'Search Markdown notes in the current local Vault. Returns read-only source references and excerpts, including ordinary Obsidian notes.',
            inputSchema: z
              .object({
                query: z.string().trim().min(1).max(500),
                limit: z.number().int().min(1).max(20).default(10),
              })
              .strict(),
            outputSchema: z.object({ items: z.array(reference).max(20) }),
            annotations,
          },
          (input) =>
            read('knowledge_search', async () => ({
              items: (
                await knowledge.listRelevantNotes(context.identityId, input.query, input.limit)
              )
                .slice(0, input.limit)
                .map(project),
            })),
        );
        server.registerTool(
          'knowledge_get',
          {
            description:
              'Read a local Vault note using the exact source reference or stable documentId returned by knowledge_search. Supply exactly one; changed sources must be searched again.',
            inputSchema: z
              .object({
                documentId: KnowledgeDocumentIdWireSchema.optional(),
                source: KnowledgeContextSourceSchema.optional(),
                spaceId: z.string().min(1).max(512).optional(),
              })
              .strict(),
            outputSchema: z.object({
              note: reference.extend({ content: z.string() }).nullable(),
            }),
            annotations,
          },
          (input) =>
            read('knowledge_get', async () => {
              if (Boolean(input.documentId) === Boolean(input.source))
                throw new GatewayReadError('VALIDATION_ERROR');
              const note = input.source
                ? await knowledge.getNoteBySource(context.identityId, input.source)
                : await knowledge.getNoteById(
                    context.identityId,
                    KnowledgeDocumentIdSchema.parse(input.documentId),
                    input.spaceId,
                  );
              if (!note) return { note: null };
              if (Buffer.byteLength(note.content) > 100 * 1024)
                throw new GatewayReadError('RESPONSE_TOO_LARGE');
              return { note: { ...project(note), content: note.content } };
            }),
        );
      }
      if (knowledgeDrafts) {
        type DraftCallResult = {
          content: { type: 'text'; text: string }[];
          structuredContent?: Record<string, unknown>;
          isError?: boolean;
        };
        const draftCall = async (
          toolName:
            | 'knowledge_draft_get'
            | 'knowledge_draft_create'
            | 'knowledge_draft_update'
            | 'knowledge_draft_deliver',
          operationId: string,
          scope: 'knowledge:read' | 'knowledge:write',
          work: () => Promise<Record<string, unknown>>,
        ): Promise<DraftCallResult> => {
          try {
            const value = await context.executeAuthorized(operationId, toolName, async () => {
              await context.authorize(scope);
              return context.track(work);
            });
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(value) }],
              structuredContent: value,
            };
          } catch (error) {
            const rawCode = error instanceof Error && 'code' in error ? error.code : undefined;
            const parsedCode = GatewayFailureCodeSchema.safeParse(rawCode);
            const code =
              rawCode === 'LOCAL_AGENT_PERMISSION_DENIED'
                ? 'PERMISSION_DENIED'
                : parsedCode.success
                  ? parsedCode.data
                  : error instanceof z.ZodError
                    ? 'VALIDATION_ERROR'
                    : 'INTERNAL_ERROR';
            return {
              isError: true,
              content: [{ type: 'text' as const, text: code }],
              structuredContent: { error: { code } },
            };
          }
        };
        const draftRead = {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        };
        const draftWrite = {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        };
        server.registerTool(
          'knowledge_draft_get',
          {
            description:
              'Read one owned knowledge draft by id, including its current revision and reviewed Markdown. Foreign and missing ids both answer a null draft.',
            inputSchema: KnowledgeDraftGetInputSchema,
            outputSchema: KnowledgeDraftGetOutputSchema,
            annotations: draftRead,
          },
          (input) =>
            draftCall('knowledge_draft_get', 'knowledge.get', 'knowledge:read', async () =>
              KnowledgeDraftGetOutputSchema.parse({
                draft: await knowledgeDrafts.get(context.identityId, input),
              }),
            ),
        );
        if (context.writeScopes.includes('knowledge:write')) {
          server.registerTool(
            'knowledge_draft_create',
            {
              description:
                'Create an owned knowledge draft for later review. Nothing is written to the Vault until knowledge_draft_deliver is called with the reviewed revision.',
              inputSchema: KnowledgeDraftCreateInputSchema,
              outputSchema: KnowledgeDraftOutputSchema,
              annotations: draftWrite,
            },
            (input) =>
              draftCall(
                'knowledge_draft_create',
                'knowledge.note.create',
                'knowledge:write',
                async () =>
                  KnowledgeDraftOutputSchema.parse({
                    draft: await knowledgeDrafts.create(context.identityId, input),
                  }) as unknown as Record<string, unknown>,
              ),
          );
          server.registerTool(
            'knowledge_draft_update',
            {
              description:
                'Update a draft field set under an expectedRevision fence. A stale or already-delivered revision answers CONFLICT.',
              inputSchema: KnowledgeDraftUpdateInputSchema,
              outputSchema: KnowledgeDraftOutputSchema,
              annotations: draftWrite,
            },
            (input) =>
              draftCall(
                'knowledge_draft_update',
                'knowledge.note.update',
                'knowledge:write',
                async () =>
                  KnowledgeDraftOutputSchema.parse({
                    draft: await knowledgeDrafts.update(context.identityId, input),
                  }) as unknown as Record<string, unknown>,
              ),
          );
          server.registerTool(
            'knowledge_draft_deliver',
            {
              description:
                'Confirm one reviewed draft revision and create the note in the selected local Vault. The same revision is idempotent and never creates a duplicate note.',
              inputSchema: KnowledgeDraftDeliverInputSchema,
              outputSchema: KnowledgeDraftDeliverReceiptSchema,
              annotations: draftWrite,
            },
            (input) =>
              draftCall(
                'knowledge_draft_deliver',
                'knowledge.note.create',
                'knowledge:write',
                async () =>
                  KnowledgeDraftDeliverReceiptSchema.parse(
                    await knowledgeDrafts.deliver(context.identityId, input, context),
                  ) as unknown as Record<string, unknown>,
              ),
          );
        }
      }
      if (
        domains?.bindKnowledgeNote &&
        context.writeScopes.includes('knowledge:write') &&
        context.writeScopes.includes('goals:write')
      ) {
        const binder = domains.bindKnowledgeNote;
        server.registerTool(
          'knowledge_note_bind',
          {
            description:
              'Reference an existing whole Vault note and bind it to a Goal. Writes only a stable frontmatter identity marker; preserves the body. Retry the same requestId and candidate idempotently; partial results require retry.',
            inputSchema: BindGoalKnowledgeNoteReqSchema.shape,
          },
          async (input) => {
            try {
              const value = await context.executeAuthorized(
                'knowledge.note.update',
                'knowledge_note_bind',
                async () => {
                  await context.authorize('knowledge:write');
                  await context.authorize('goals:write');
                  return context.track(() =>
                    binder.bind(context.identityId, BindGoalKnowledgeNoteReqSchema.parse(input)),
                  );
                },
              );
              return {
                content: [{ type: 'text' as const, text: JSON.stringify(value) }],
                structuredContent: value,
              };
            } catch (error) {
              const code =
                error instanceof Error && 'code' in error && typeof error.code === 'string'
                  ? error.code
                  : 'INTERNAL_ERROR';
              return { isError: true, content: [{ type: 'text' as const, text: code }] };
            }
          },
        );
      }
      // Direct Vault writes are a native-session capability. External MCP
      // clients keep the draft/deliver contract, so this retirement does not
      // grant them unattended write access.
      if (
        domains?.knowledgeNoteWrites &&
        context.origin !== 'client' &&
        context.writeScopes.includes('knowledge:write')
      ) {
        const knowledgeNoteWrites = domains.knowledgeNoteWrites;
        const noteResult = z.object({
          created: z.boolean(),
          note: z.object({
            documentId: z.string(),
            relativePath: z.string(),
            title: z.string(),
            contentHash: z.string(),
          }),
        });
        const writeNote = async (
          toolName: 'knowledge_note_create' | 'knowledge_note_update',
          operationId: string,
          input: {
            relativePath: string;
            contentMarkdown: string;
            expectedContentHash?: string;
          },
          knowledgeDocumentId?: string,
        ) => {
          try {
            const value = await context.executeAuthorized(operationId, toolName, async () => {
              await context.authorize('knowledge:write');
              const contentHash = createHash('sha256').update(input.contentMarkdown).digest('hex');
              // The tool call request id is stable across transport retries, so
              // an identical retry replays the durable write instead of
              // appending a second note.
              const requestId = `local-tool:${context.requestId}:${toolName}:${input.relativePath}:${contentHash}`;
              const result = await context.track(() =>
                knowledgeNoteWrites.writeKnowledgeNote({
                  identityId: context.identityId,
                  context,
                  relativePath: input.relativePath,
                  contentMarkdown: input.contentMarkdown,
                  requestId,
                  ...(input.expectedContentHash
                    ? { expectedContentHash: input.expectedContentHash }
                    : {}),
                  ...(knowledgeDocumentId
                    ? { knowledgeDocumentId: KnowledgeDocumentIdSchema.parse(knowledgeDocumentId) }
                    : {}),
                }),
              );
              const output = noteResult.parse({
                created: result.created,
                note: {
                  documentId: result.note.id,
                  relativePath: result.note.path,
                  title: result.note.name,
                  contentHash,
                },
              });
              await context.authorize('knowledge:write');
              return output;
            });
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(value) }],
              structuredContent: value as Record<string, unknown>,
            };
          } catch (error) {
            const parsedCode = GatewayFailureCodeSchema.safeParse(
              error instanceof Error && 'code' in error ? error.code : undefined,
            );
            const code = parsedCode.success
              ? parsedCode.data
              : error instanceof z.ZodError
                ? 'VALIDATION_ERROR'
                : 'INTERNAL_ERROR';
            return {
              isError: true,
              content: [{ type: 'text' as const, text: code }],
              structuredContent: { error: { code } },
            };
          }
        };
        const noteWriteAnnotations = {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        };
        server.registerTool(
          'knowledge_note_create',
          {
            description:
              'Create a Markdown note in the currently selected local Vault. The write happens immediately; an existing path or duplicate document identity is rejected instead of overwritten.',
            inputSchema: z
              .object({
                relativePath: z.string().trim().min(1).max(1024),
                contentMarkdown: z.string().min(1).max(400_000),
              })
              .strict(),
            outputSchema: noteResult,
            annotations: noteWriteAnnotations,
          },
          (input) => {
            const contentHash = createHash('sha256').update(input.contentMarkdown).digest('hex');
            const documentId = deterministicKnowledgeDocumentId(
              `local-tool:${context.requestId}:knowledge_note_create:${input.relativePath}:${contentHash}`,
            );
            return writeNote('knowledge_note_create', 'knowledge.note.create', input, documentId);
          },
        );
        server.registerTool(
          'knowledge_note_update',
          {
            description:
              'Replace an existing local Vault note. Requires the sha256 returned by a prior read; a stale hash or changed path is rejected and the file is replaced atomically.',
            inputSchema: z
              .object({
                relativePath: z.string().trim().min(1).max(1024),
                contentMarkdown: z.string().min(1).max(400_000),
                expectedContentHash: z.string().regex(/^[a-f0-9]{64}$/),
              })
              .strict(),
            outputSchema: noteResult,
            annotations: noteWriteAnnotations,
          },
          (input) => writeNote('knowledge_note_update', 'knowledge.note.update', input),
        );
      }
      // Local AI sessions are read through the bounded projection only; the
      // provider credential and permission tables have no tool surface.
      registerLocalConversationReadTools(server, assistantConversations, context);
      const writeCall: ReadToolCall = async <T extends object>(
        toolName: Parameters<ReadToolCall>[0],
        _scope: Parameters<ReadToolCall>[1],
        work: () => Promise<T>,
      ) => {
        try {
          const operationId = permissionOperationForTool(toolName)?.id ?? toolName;
          const receipt = await context.executeAuthorized(operationId, toolName, () =>
            context.track(work),
          );
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(receipt) }],
            structuredContent: receipt as Record<string, unknown>,
          };
        } catch (error) {
          const failure = z
            .object({
              code: z.enum(['LOCAL_AGENT_PERMISSION_DENIED', 'PERMISSION_DENIED']),
            })
            .safeParse(error);
          const code =
            error instanceof GoalAgentMutationError ||
            error instanceof TaskAgentMutationError ||
            error instanceof RoutineAgentMutationError
              ? error.code
              : failure.success
                ? failure.data.code === 'PERMISSION_DENIED'
                  ? 'PERMISSION_DENIED'
                  : 'FORBIDDEN'
                : error instanceof GatewayReadError
                  ? error.code
                  : error instanceof z.ZodError
                    ? 'VALIDATION_ERROR'
                    : error instanceof GoalIntentCommitBlockedError
                      ? error.code
                      : 'INTERNAL_ERROR';
          return {
            isError: true,
            content: [{ type: 'text' as const, text: code }],
          };
        }
      };
      type OwnerMutationAuthority = {
        connectionId: string;
        goalWriteAllowed: boolean;
        authorize(tx: IElectronDatabaseTransaction): Promise<void>;
      };
      // Notification lifecycle calls have no owner transaction boundary in the
      // desktop module, so the connection revision and write scope are
      // revalidated immediately before each owner call.
      const notificationTransition = async (
        authority: GatewayWriteAuthority,
        invoke: () => Promise<Result<unknown>>,
      ) => {
        if (!authority.scopes.includes('notifications:write'))
          throw new GatewayReadError('FORBIDDEN');
        await context.authorize('notifications:write');
        return projectNotificationFact(ownerResult(await invoke()));
      };
      // Calendar writes have the same shape: the connection revision and
      // `schedules:write` are revalidated immediately before the owner call.
      const scheduleWrite = async (
        authority: GatewayWriteAuthority,
        invoke: () => Promise<Result<unknown>>,
      ) => {
        if (!authority.scopes.includes('schedules:write')) throw new GatewayReadError('FORBIDDEN');
        await context.authorize('schedules:write');
        return ownerResult(await invoke());
      };
      server.registerTool(
        'task_draft_create',
        {
          inputSchema: GatewayTaskCreateSchema,
          description: 'Persist an immutable Task owner draft for review before apply.',
        },
        (input) =>
          writeCall('task_plan_create', 'tasks:write', () =>
            taskWrites.saveDraft(
              input,
              {
                identityId: context.identityId,
                requestId: context.runId || context.connectionId,
                traceId: context.runId || context.connectionId,
                startedAt: Date.now(),
                source: 'http',
              },
              mutationAuthority('tasks:write'),
            ),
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
            drafts: await taskWrites.listDrafts(
              {
                identityId: context.identityId,
                requestId: context.runId || context.connectionId,
                traceId: context.runId || context.connectionId,
                startedAt: Date.now(),
                source: 'http',
              },
              mutationAuthority('tasks:write'),
            ),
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
            await taskWrites.discardDraft(
              input,
              {
                identityId: context.identityId,
                requestId: context.runId || context.connectionId,
                traceId: context.runId || context.connectionId,
                startedAt: Date.now(),
                source: 'http',
              },
              mutationAuthority('tasks:write'),
            );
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
            taskWrites.applyDraft(
              input,
              {
                identityId: context.identityId,
                requestId: context.runId || context.connectionId,
                traceId: context.runId || context.connectionId,
                startedAt: Date.now(),
                source: 'http',
              },
              mutationAuthority('tasks:write'),
            ),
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
            goalWrites.saveDraft(
              input,
              {
                identityId: context.identityId,
                requestId: context.runId || context.connectionId,
                traceId: context.runId || context.connectionId,
                startedAt: Date.now(),
                source: 'http',
              },
              mutationAuthority('goals:write'),
            ),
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
            drafts: await goalWrites.listDrafts(
              {
                identityId: context.identityId,
                requestId: context.runId || context.connectionId,
                traceId: context.runId || context.connectionId,
                startedAt: Date.now(),
                source: 'http',
              },
              mutationAuthority('goals:write'),
            ),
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
            await goalWrites.discardDraft(
              input,
              {
                identityId: context.identityId,
                requestId: context.runId || context.connectionId,
                traceId: context.runId || context.connectionId,
                startedAt: Date.now(),
                source: 'http',
              },
              mutationAuthority('goals:write'),
            );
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
            goalWrites.applyDraft(
              input,
              {
                identityId: context.identityId,
                requestId: context.runId || context.connectionId,
                traceId: context.runId || context.connectionId,
                startedAt: Date.now(),
                source: 'http',
              },
              mutationAuthority('goals:write'),
            ),
          ),
      );
      const scheduleReceipt = (dto: unknown) => {
        const row = dto as Record<string, unknown>;
        return ScheduleWriteReceiptSchema.parse({
          id: String(row.id),
          version: row.version,
          updatedAt: row.updatedAt,
        });
      };
      // The bridge revalidates the connection revision and the tool's write
      // scope inside every owner transaction; a port must never bypass it.
      const mutationAuthority = (
        scope: 'goals:write' | 'tasks:write' | 'routines:write',
      ): OwnerMutationAuthority => ({
        connectionId: context.connectionId,
        goalWriteAllowed: context.writeScopes.includes('goals:write'),
        authorize: (tx) => context.authorize(scope, tx),
      });
      const assertRelationVisible = async (raw: unknown, cx: ExecutionContext) => {
        const input = CreateRelationReqSchema.parse(raw);
        for (const node of [input.subject, input.object]) {
          if (
            node.type === 'external' ||
            !(await isRelationNodeVisible(
              { type: node.type === 'note' ? 'knowledge' : node.type, id: node.id } as Parameters<
                typeof isRelationNodeVisible
              >[0],
              cx,
              undefined,
              relationVisibility,
            ))
          )
            throw new GatewayReadError('FORBIDDEN');
        }
        return input;
      };
      const writes: GatewayWritePort = {
        ...(domains?.relations
          ? {
              ...(domains.bindKnowledgeNote
                ? {
                    knowledgeEnsureIdentity: async (raw: unknown) => {
                      const { candidate } = BindGoalKnowledgeNoteReqSchema.pick({
                        candidate: true,
                      }).parse(raw);
                      const { knowledgeDocument } =
                        await domains.bindKnowledgeNote!.ensureIdentity(candidate);
                      return { type: 'note' as const, id: knowledgeDocument.documentId };
                    },
                  }
                : {}),
              relationCreate: async (raw, cx) =>
                domains.relations!.service.add(cx.identityId, await assertRelationVisible(raw, cx)),
              relationDelete: async (raw, cx) => ({
                removed: await domains.relations!.service.removeExact(
                  cx.identityId,
                  await assertRelationVisible(raw, cx),
                ),
              }),
            }
          : {}),
        goalCreate(input, cx) {
          const parsed = GatewayGoalCreateSchema.parse(input);
          // The run's user message cannot change mid-run, so one check before the owner write is enough.
          if (context.origin === 'run') {
            assertGoalIntentCanCommit(context.goalIntent ?? JSON.stringify(parsed.goal));
          }
          // With the visible form available, a hidden write would leave the user nothing to review operations.
          if (context.origin === 'run' && panels) assertGoalDirectWriteAllowed(context.goalIntent);
          return goalWrites.create(parsed, cx, mutationAuthority('goals:write'));
        },
        goalUpdate(input, cx) {
          return goalWrites.update(
            GatewayGoalUpdateSchema.parse(input),
            cx,
            mutationAuthority('goals:write'),
          );
        },
        keyResultCreate(input, cx) {
          return goalWrites.createKeyResult(
            GatewayKeyResultCreateSchema.parse(input),
            cx,
            mutationAuthority('goals:write'),
          );
        },
        keyResultUpdate(input, cx) {
          return goalWrites.updateKeyResult(
            GatewayKeyResultUpdateSchema.parse(input),
            cx,
            mutationAuthority('goals:write'),
          );
        },
        taskCreate(input, cx) {
          const parsed = GatewayTaskCreateSchema.parse(input);
          if (parsed.plan.goalBinding && !context.writeScopes.includes('goals:write'))
            throw new GatewayReadError('FORBIDDEN');
          return taskWrites.create(parsed, cx, mutationAuthority('tasks:write'));
        },
        taskUpdate(input, cx) {
          const parsed = GatewayTaskUpdateSchema.parse(input);
          if (
            parsed.changes.goalBinding !== undefined &&
            !context.writeScopes.includes('goals:write')
          )
            throw new GatewayReadError('FORBIDDEN');
          return taskWrites.update(parsed, cx, mutationAuthority('tasks:write'));
        },
        taskComplete(input, cx) {
          return taskWrites.complete(
            GatewayTaskCompleteSchema.parse(input),
            cx,
            mutationAuthority('tasks:write'),
          );
        },
        routineCreate(input, cx) {
          return routineWrites.create(
            GatewayRoutineCreateSchema.parse(input),
            cx,
            mutationAuthority('routines:write'),
          );
        },
        routineUpdate(input, cx) {
          return routineWrites.update(
            GatewayRoutineUpdateSchema.parse(input),
            cx,
            mutationAuthority('routines:write'),
          );
        },
        // Permanent deletion always needs a fresh user approval. External
        // persistent-token clients have no interactive approval channel, so
        // do not advertise an operation they can never safely complete.
        routineDelete:
          context.origin === 'client'
            ? undefined
            : (input, cx) =>
                routineWrites.delete(
                  GatewayRoutineDeleteSchema.parse(input),
                  cx,
                  mutationAuthority('routines:write'),
                ),
        routinePause(input, cx) {
          return routineWrites.pause(
            GatewayRoutinePauseSchema.parse(input),
            cx,
            mutationAuthority('routines:write'),
          );
        },
        routineOverride(input, cx) {
          return routineWrites.override(
            GatewayRoutineOverrideSchema.parse(input),
            cx,
            mutationAuthority('routines:write'),
          );
        },
        notificationMarkRead: notificationInbox
          ? async (input, cx, authority) => {
              const { id } = NotificationMarkReadInputSchema.parse(input);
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
              const { id } = NotificationMarkUnreadInputSchema.parse(input);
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
              const patch = NotificationPreferencesInputSchema.parse(input);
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
        scheduleCreate: scheduleEventApi
          ? async (input, cx, authority) => {
              const parsed = ScheduleCreateInputSchema.parse(input);
              return scheduleReceipt(
                await scheduleWrite(authority, () => scheduleEventApi.createEvent(parsed, cx)),
              );
            }
          : undefined,
        scheduleUpdate: scheduleEventApi
          ? async (input, cx, authority) => {
              const parsed = ScheduleUpdateInputSchema.parse(input);
              return scheduleReceipt(
                await scheduleWrite(authority, () =>
                  scheduleEventApi.updateEvent(
                    parsed.id,
                    { ...parsed.changes, expectedVersion: parsed.expectedVersion },
                    cx,
                  ),
                ),
              );
            }
          : undefined,
        scheduleReschedule: scheduleEventApi
          ? async (input, cx, authority) => {
              const parsed = ScheduleRescheduleInputSchema.parse(input);
              const dto = await scheduleWrite(authority, () =>
                scheduleEventApi.updateEvent(
                  parsed.id,
                  { range: parsed.range, expectedVersion: parsed.expectedVersion },
                  cx,
                ),
              );
              const receipt = scheduleReceipt(dto);
              return ScheduleRescheduleReceiptSchema.parse({
                ...receipt,
                range: (dto as Record<string, unknown>).range,
              });
            }
          : undefined,
        // Permanent deletion needs a fresh user approval every time. External
        // persistent-token clients have no interactive approval channel, so the
        // tool is not advertised to them at all.
        scheduleDelete:
          scheduleEventApi && context.origin !== 'client'
            ? async (input, cx, authority) => {
                const parsed = ScheduleDeleteInputSchema.parse(input);
                await scheduleWrite(authority, () =>
                  scheduleEventApi.deleteEvent(parsed.id, cx, parsed.expectedVersion),
                );
                return ScheduleDeleteReceiptSchema.parse({ id: parsed.id, deleted: true });
              }
            : undefined,
      };
      const writeAuthority: GatewayWriteAuthority = {
        connectionId: context.connectionId,
        credentialType: 'pat',
        scopes: context.writeScopes,
        // The local gate revalidates the tool scope and connection revision
        // inside every owner transaction (mutationAuthority); this shared
        // shape only needs to refuse a revoked grant.
        authorize: () => context.authorize('read'),
      };
      registerWriteTools(server, writes, context, context.writeScopes, writeAuthority, writeCall);
      registerGoalPlanTools(server, {
        writes,
        context,
        authority: writeAuthority,
        call: writeCall,
        signal: context.signal,
        deadlineAt: context.deadlineAt,
      });
      if (panels) {
        async function runPanelAction(command: GoalPanelCommand) {
          try {
            if (command.action === 'submit') assertGoalIntentCanCommit(context.goalIntent ?? '');
            const scope = command.action === 'snapshot' ? 'read' : 'goals:write';
            await context.authorize(scope);
            let response;
            if (command.action === 'submit') {
              const snapshot = await panelBridge!.executeCommand(context, {
                action: 'snapshot',
              });
              const operationId = goalPanelSubmitOperationId(snapshot.snapshot?.mode === 'edit');
              response = await context.executeAuthorized(
                operationId,
                'goal_panel_submit',
                async () => {
                  await context.authorize(scope);
                  return context.track(() => panelBridge!.executeCommand(context, command));
                },
              );
            } else {
              response = await context.track(() => panelBridge!.executeCommand(context, command));
            }
            if (!response.ok) {
              return {
                isError: true,
                content: [
                  {
                    type: 'text' as const,
                    text: response.error?.message ?? 'Panel command failed',
                  },
                ],
                structuredContent: {
                  error: response.error,
                  snapshot: response.snapshot,
                },
              };
            }
            const structured = response.submitResult
              ? {
                  submitResult: response.submitResult,
                  snapshot: response.snapshot,
                }
              : { snapshot: response.snapshot };
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(structured) }],
              structuredContent: structured,
            };
          } catch (error) {
            return {
              isError: true,
              content: [
                {
                  type: 'text' as const,
                  text: error instanceof Error ? error.message : 'INTERNAL_ERROR',
                },
              ],
            };
          }
        }

        server.registerTool(
          'goal_panel_snapshot',
          {
            description:
              'Get a bounded snapshot of the current Goal business panel, including draft state, key results, dirty/busy status, and allowed actions.',
            inputSchema: z.object({}).strict(),
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
            },
          },
          () => runPanelAction({ action: 'snapshot' }),
        );

        if (context.writeScopes.includes('goals:write')) {
          server.registerTool(
            'goal_panel_open',
            {
              description:
                'Open the Goal editor panel in create or edit mode and claim exclusive control for this run.',
              inputSchema: z
                .object({
                  mode: z.enum(['create', 'edit']).optional(),
                  goalId: z.string().optional(),
                })
                .strict(),
              annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
            },
            (input) =>
              runPanelAction({
                action: 'open',
                mode: input.mode,
                goalId: input.goalId,
              }),
          );

          server.registerTool(
            'goal_panel_patch',
            {
              description:
                'Patch fields of the controlled Goal draft. Changes are reflected in the Vue form immediately.',
              inputSchema: GoalPanelPatchCommandSchema.omit({ action: true }),
              annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
            },
            (input) => runPanelAction({ action: 'patch', ...input }),
          );

          server.registerTool(
            'goal_panel_add_key_result',
            {
              description: 'Add a new Key Result to the controlled Goal draft.',
              inputSchema: GoalPanelAddKeyResultCommandSchema.omit({
                action: true,
              }),
              annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
              },
            },
            (input) => runPanelAction({ action: 'add_key_result', ...input }),
          );

          server.registerTool(
            'goal_panel_remove_key_result',
            {
              description: 'Remove a Key Result by index from the controlled Goal draft.',
              inputSchema: GoalPanelRemoveKeyResultCommandSchema.omit({
                action: true,
              }),
              annotations: {
                readOnlyHint: false,
                destructiveHint: true,
                idempotentHint: false,
                openWorldHint: false,
              },
            },
            (input) => runPanelAction({ action: 'remove_key_result', ...input }),
          );

          server.registerTool(
            'goal_panel_focus',
            {
              description:
                'Focus a specific field in the controlled Goal form (name, summary, or description).',
              inputSchema: GoalPanelFocusCommandSchema.omit({ action: true }),
              annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
            },
            (input) => runPanelAction({ action: 'focus', ...input }),
          );

          server.registerTool(
            'goal_panel_submit',
            {
              description:
                'Validate and persist the controlled Goal draft through the real owner form. Returns saved goal information and releases panel.',
              inputSchema: GoalPanelSubmitCommandSchema.omit({ action: true }),
              annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
              },
            },
            (input) => runPanelAction({ action: 'submit', ...input }),
          );

          server.registerTool(
            'goal_panel_release',
            {
              description: 'Release exclusive control of the Goal panel.',
              inputSchema: z.object({}).strict(),
              annotations: {
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
            },
            () => runPanelAction({ action: 'release' }),
          );
        }
      }
      registerReadTools(
        server,
        {
          cursorSecret,
          tasks: taskReadPort,
          goals: goalReadPort,
          routines: routineReads,
          ...(notificationReadPort ? { notifications: notificationReadPort } : {}),
          ...(scheduleReadPort ? { schedules: scheduleReadPort } : {}),
          ...(domains?.labels ? { labels: domains.labels } : {}),
          ...(domains?.agents ? { agents: domains.agents } : {}),
          ...(relationReadPort ? { relations: relationReadPort } : {}),
        },
        context,
        { deadlineAt: context.deadlineAt, signal: context.signal },
        [
          'goals:read',
          'tasks:read',
          'routines:read',
          ...(notificationReadPort ? ['notifications:read'] : []),
          ...(scheduleReadPort ? ['schedules:read'] : []),
          ...(domains?.labels ? ['labels:read'] : []),
          ...(domains?.agents ? ['ai:read'] : []),
          ...(relationReadPort ? ['relations:read', 'relations:write'] : []),
        ],
        async (toolName, scope, work) => {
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
        },
      );
    },
  });
}

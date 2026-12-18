/**
 * Domain seams the Desktop local-agent tool host can bind, plus the adapter
 * shims that normalize richer owner ports into the gateway's narrower read
 * contracts.
 *
 * The host composes these optional seams in `compose-ai.ts`; every member is
 * absent when its domain is unavailable, and absence removes the corresponding
 * tools instead of weakening authorization.
 */
import {
  GatewayFailureCodeSchema,
  GatewayReadError,
  projectNotificationFact,
  projectNotificationPreferences,
  type AgentArchiveReadPort,
  type LabelReadPort,
  type NotificationReadPort,
  type ScheduleReadPort,
} from '@memoflow/agent-gateway';
import type { NotificationInboxPort } from '@memoflow/notification';
import type { ScheduleEventApplicationPort } from '@memoflow/schedule';
import type { Result } from '@memoflow/transport-contracts/result';
import { IdentityId } from '@memoflow/utils/domain';
import type { IKnowledgeNoteWritePort, PlatformContextService } from '@memoflow/ai';
import type { KnowledgeDocumentRefResolver, RelationService } from '@memoflow/relation';
import type { RoutineConfigurationQueryPort } from '@memoflow/routine/routine-runtime';
import type { BindGoalKnowledgeNoteService } from '../relation/bind-goal-knowledge-note';
import type { PluginToolRegistry } from '../../plugins/plugin-tool-registry';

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
  /** Direct native write port; never advertised to external MCP clients. */
  readonly knowledgeNoteWrites?: IKnowledgeNoteWritePort;
}

export function isNotificationInbox(
  port: NotificationReadPort | NotificationInboxPort,
): port is NotificationInboxPort {
  return 'createNotification' in port && 'markAsRead' in port && 'updatePreferences' in port;
}

export function bindNotificationReadPort(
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

export function bindScheduleReadPort(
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

export function ownerResult<T>(result: Result<T>): T {
  if (result.ok) return result.data;
  const parsed = GatewayFailureCodeSchema.safeParse(result.error.code);
  throw new GatewayReadError(parsed.success ? parsed.data : 'INTERNAL_ERROR');
}

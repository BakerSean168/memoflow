/**
 * Story-only in-memory facts and owner ports for the AppShell panorama.
 *
 * The same fact set feeds Goal, Task, Routine, Schedule and Notification, so a
 * completion or snooze performed in one preview is visible in the others and in
 * the notification badge. Nothing here touches HTTP, IPC, a Vault or a profile.
 *
 * Ports are typed against the production client interfaces. Reads needed by the
 * mounted shell are implemented; an unexpected call fails loudly instead of
 * pretending the owner returned an empty result.
 */
import { fail, ok } from '@memoflow/transport-contracts/result';
import type { Result } from '@memoflow/transport-contracts/result';
import type { AccountClientPort } from '@memoflow/account-client';
import type {
  AIClientPort,
  AssistantRuntimeClient,
  RuntimeUsageClient,
  WorkflowRuntimeClient,
} from '@memoflow/ai-client';
import type {
  AssistantRuntimeMessageView,
  AIConversationClientDTO,
  ConversationListRes,
} from '@memoflow/ai-contracts';
import type { GoalClientDTO, GoalHomeProgressSummary } from '@memoflow/goal-contracts';
import type { GoalClientPort } from '@memoflow/goal-client';
import type { GoalKnowledgeClientPort } from '@memoflow/relation-contracts';
import type { LabelClientPort } from '@memoflow/label-contracts';
import type { NotificationClientDTO } from '@memoflow/notification-contracts';
import type { NotificationClientPort } from '@memoflow/notification-client';
import type {
  KnowledgeNoteCollectionItem,
  KnowledgeNoteProjectionSummaryDTO,
  LocalVaultBindingSnapshotDTO,
  LocalVaultGitChanges,
  LocalVaultNoteSummaryDTO,
  ScanLocalVaultRes,
} from '@memoflow/repository-contracts';
import type { RepositoryClientPort } from '@memoflow/repository-client';
import type { RoutineClientPort } from '@memoflow/routine-client';
import type { RoutineUpcomingOccurrence } from '@memoflow/routine-contracts';
import type { CalendarEntryClientDTO } from '@memoflow/schedule-contracts';
import type { ScheduleClientPort } from '@memoflow/schedule-client';
import type { TaskClientPort } from '@memoflow/task-client';
import type { TaskOccurrenceClientDTO, TaskPlanClientDTO } from '@memoflow/task-contracts';
import type { SettingClientPort } from '@memoflow/setting-client';
import type { DataPortabilityClientPort } from '@memoflow/data-portability-contracts';
import type { ExternalAgentClientPort } from '@memoflow/cloud-auth-contracts';
import type {
  CloudAuthClientPort,
  CloudAuthDesktopClientPort,
} from '@memoflow/cloud-auth-contracts';
import { createMockGoal } from '@memoflow/goal-contracts/test-support/goal.mock';
import {
  createMockTaskOccurrence,
  createMockTaskPlan,
} from '@memoflow/task-contracts/test-support/task.mock';
import { getProductTime } from '../../../shared/utils/product-time';
import { requireYmd, type Hm } from '@memoflow/shared-primitives';

export type PanoramaDensity = 'full' | 'empty' | 'sparse';
export type PanoramaSurface = 'desktop' | 'web';

interface OwnerAction {
  kind: 'owner-command';
  actionKey: string;
  commandKey: string;
  labelKey: string;
  owner: { type: 'routine' | 'task'; id: string };
}

interface PanoramaNotification extends NotificationClientDTO {
  owner?: { type: 'routine' | 'task'; id: string };
  dueAt?: number;
}

export interface PanoramaFacts {
  identityId: string;
  now: number;
  goals: GoalClientDTO[];
  goalSummary: GoalHomeProgressSummary;
  plans: TaskPlanClientDTO[];
  occurrences: TaskOccurrenceClientDTO[];
  routines: RoutineUpcomingOccurrence[];
  entries: CalendarEntryClientDTO[];
  notifications: PanoramaNotification[];
  vault: LocalVaultBindingSnapshotDTO;
  vaultNotes: LocalVaultNoteSummaryDTO[];
  vaultChanges: LocalVaultGitChanges;
  conversations: AIConversationClientDTO[];
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function ymd(now: number, offsetDays = 0): string {
  return String(getProductTime().calendar.toYmd(now + offsetDays * DAY));
}

function at(now: number, offsetMs: number): number {
  return now + offsetMs;
}

function goal(
  id: string,
  name: string,
  progress: number,
  targetDate: string | null,
  status: GoalClientDTO['status'] = 'InProgress',
): GoalClientDTO {
  return createMockGoal({
    id: id as GoalClientDTO['id'],
    identityId: 'panorama-local' as GoalClientDTO['identityId'],
    name,
    status,
    overallProgress: progress,
    target: targetDate ? { kind: 'day', date: requireYmd(targetDate) } : null,
    updatedAt: Date.now(),
    labels: [],
  });
}

function taskPlan(id: string, name: string, now: number): TaskPlanClientDTO {
  return createMockTaskPlan({
    id: id as TaskPlanClientDTO['id'],
    identityId: 'panorama-local' as TaskPlanClientDTO['identityId'],
    name,
    status: 'Active',
    outcome: 'Open',
    schedule: { kind: 'OneTime', date: requireYmd(ymd(now)), timing: { kind: 'AllDay' } },
    updatedAt: now,
  });
}

function occurrence(
  id: string,
  planId: string,
  title: string,
  dueAt: number,
  status: TaskOccurrenceClientDTO['status'],
  now: number,
): TaskOccurrenceClientDTO {
  return createMockTaskOccurrence({
    id: id as TaskOccurrenceClientDTO['id'],
    planId: planId as TaskOccurrenceClientDTO['planId'],
    identityId: 'panorama-local' as TaskOccurrenceClientDTO['identityId'],
    occurrenceKey: `${planId}:${id}`,
    scheduleSnapshot: {
      date: requireYmd(ymd(now)),
      timing: {
        kind: 'At',
        time: getProductTime().format.hm(dueAt) as Hm,
      },
    },
    status,
    dueAt,
    isOverdue: dueAt < now && status === 'Pending',
    updatedAt: now,
  });
}

function routine(
  id: string,
  title: string,
  occurrenceAt: number,
  timingStatus: RoutineUpcomingOccurrence['timingStatus'],
  description: string | null = null,
  intervalMs?: number,
): RoutineUpcomingOccurrence {
  return {
    identityId: 'panorama-local',
    routineId: id,
    occurrenceKey: `${id}:${timingStatus}:${occurrenceAt}`,
    title,
    description,
    occurrenceAt,
    ...(intervalMs ? { intervalMs } : {}),
    timingStatus,
    endAt: null,
    revision: 2,
    editable: false,
  };
}

function timed(id: string, title: string, start: number, end: number): CalendarEntryClientDTO {
  return {
    id: id as CalendarEntryClientDTO['id'],
    identityId: 'panorama-local' as CalendarEntryClientDTO['identityId'],
    title,
    range: { kind: 'Timed', start, end },
    version: 1,
    createdAt: start,
    updatedAt: start,
  };
}

function allDay(
  id: string,
  title: string,
  start: string,
  end: string | null = null,
): CalendarEntryClientDTO {
  return {
    id: id as CalendarEntryClientDTO['id'],
    identityId: 'panorama-local' as CalendarEntryClientDTO['identityId'],
    title,
    range: { kind: 'AllDay', start: requireYmd(start), end: end ? requireYmd(end) : null },
    version: 1,
    createdAt: 0,
    updatedAt: 0,
  };
}

function notification(
  input: Omit<Partial<PanoramaNotification>, 'id' | 'title' | 'createdAt'> & {
    id: string;
    title: string;
    createdAt: number;
  },
): PanoramaNotification {
  return {
    id: input.id as NotificationClientDTO['id'],
    identityId: 'panorama-local' as NotificationClientDTO['identityId'],
    workflowKey: 'panorama.local',
    topic: 'panorama.local',
    idempotencyKey: `panorama:${input.id}`,
    title: input.title,
    content: input.content ?? '',
    type: input.type ?? 'Info',
    category: input.category ?? 'System',
    importance: input.importance ?? 'Moderate',
    urgency: input.urgency ?? 'Medium',
    relatedEntityType: input.relatedEntityType ?? null,
    relatedEntityId: input.relatedEntityId ?? null,
    navigationIntent: input.navigationIntent ?? null,
    correlationId: null,
    causationId: null,
    isRead: input.isRead ?? false,
    readAt: input.readAt ?? null,
    actions: input.actions ?? null,
    metadata: input.metadata ?? null,
    version: input.version ?? 1,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt ?? input.createdAt,
    deletedAt: input.deletedAt ?? null,
    archivedAt: input.archivedAt ?? null,
    needsAttention: input.needsAttention ?? !input.isRead,
    nextAttentionAt: input.nextAttentionAt ?? null,
    ...(input.owner ? { owner: input.owner } : {}),
    ...(input.dueAt ? { dueAt: input.dueAt } : {}),
  };
}

const routineActions: OwnerAction[] = [
  {
    kind: 'owner-command',
    actionKey: 'complete',
    commandKey: 'routine.complete',
    labelKey: 'notification.action.complete',
    owner: { type: 'routine', id: 'routine-stand' },
  },
  {
    kind: 'owner-command',
    actionKey: 'snooze',
    commandKey: 'routine.snooze',
    labelKey: 'notification.action.snooze10m',
    owner: { type: 'routine', id: 'routine-stand' },
  },
];

function emptyVault(now: number): {
  vault: LocalVaultBindingSnapshotDTO;
  notes: LocalVaultNoteSummaryDTO[];
  changes: LocalVaultGitChanges;
} {
  const bindingId =
    'ILocalVaultBindingId_panorama' as LocalVaultBindingSnapshotDTO['binding']['id'];
  const knowledgeSpaceId =
    'IKnowledgeSpaceId_panorama' as LocalVaultBindingSnapshotDTO['binding']['knowledgeSpaceId'];
  return {
    vault: {
      binding: {
        id: bindingId,
        knowledgeSpaceId,
        localProfileId: 'panorama-local',
        rootPath: '/Storybook/PanoramaVault',
        displayName: 'Panorama Vault',
        boundAt: now - 30 * DAY,
        detachedAt: null,
      },
      health: {
        bindingId,
        state: 'Available',
        observedAt: now,
        detail: null,
      },
    },
    notes: [],
    changes: { bindingId, state: 'ready', changes: [], observedAt: now },
  };
}

export function createPanoramaFacts(density: PanoramaDensity, now: number): PanoramaFacts {
  const today = ymd(now);
  const tomorrow = ymd(now, 1);

  const goals =
    density === 'empty'
      ? []
      : [
          goal('goal-release', '发布 MemoFlow 1.0', 100, today),
          goal('goal-review', '季度架构复盘', 72, tomorrow),
          ...(density === 'sparse'
            ? []
            : [
                goal('goal-health', '建立稳定的写作节奏', 35, null),
                goal('goal-knowledge', '整理知识库索引', 0, ymd(now, 4)),
                goal('goal-team', '完成团队交接文档', 58, ymd(now, 9)),
                goal('goal-reading', '读完设计系统案例集', 20, ymd(now, 14)),
              ]),
        ];

  const goalSummary: GoalHomeProgressSummary = {
    activeCount: density === 'empty' ? 0 : density === 'sparse' ? 2 : 7,
    goals: goals.slice(0, 5).map((item) => ({
      id: item.id,
      name: item.name,
      progress: item.overallProgress,
      status: item.status,
      target: item.target,
      keyResultCount: item.totalKeyResults,
    })),
  };

  const planDefs =
    density === 'empty'
      ? []
      : [
          ['plan-review', '提交评审材料'],
          ['plan-release', '发布预览构建'],
          ['plan-retro', '整理复盘记录'],
          ...(density === 'sparse' ? [] : [['plan-inbox', '清理收件箱']]),
        ];

  const plans = planDefs.map(([id, name]) => taskPlan(id, name, now));

  const occurrences =
    density === 'empty'
      ? []
      : [
          occurrence('occ-overdue', 'plan-review', '提交评审材料', now - 26 * HOUR, 'Pending', now),
          occurrence(
            'occ-current',
            'plan-release',
            '发布预览构建',
            now + 12 * MINUTE,
            'InProgress',
            now,
          ),
          occurrence('occ-done', 'plan-retro', '整理复盘记录', now - 2 * HOUR, 'Completed', now),
          ...(density === 'sparse'
            ? []
            : [
                occurrence('occ-next', 'plan-inbox', '清理收件箱', now + 3 * HOUR, 'Pending', now),
                occurrence(
                  'occ-done-late',
                  'plan-retro',
                  '整理复盘记录',
                  now - 3 * HOUR,
                  'Completed',
                  now,
                ),
              ]),
        ];

  const routines =
    density === 'empty'
      ? []
      : [
          routine(
            'routine-stand',
            '起身活动',
            now - 8 * MINUTE,
            'awaiting-completion',
            '已经连续久坐 50 分钟，起来走走吧。',
            50 * MINUTE,
          ),
          routine(
            'routine-water',
            '喝水',
            now + 14 * MINUTE,
            'scheduled',
            '一杯完整的温水。',
            45 * MINUTE,
          ),
          ...(density === 'sparse'
            ? []
            : [
                routine(
                  'routine-plan',
                  '整理明日计划',
                  now + 42 * MINUTE,
                  'scheduled',
                  '列出三件最重要的事。',
                ),
                routine(
                  'routine-runtime',
                  '本地运行提示',
                  now + 6 * MINUTE,
                  'local-runtime',
                  '本地 Agent 正在处理上一项任务。',
                ),
              ]),
        ];

  const entries: CalendarEntryClientDTO[] =
    density === 'empty'
      ? []
      : [
          allDay('entry-offsite', '团队共创日', today, tomorrow),
          timed('entry-design', '设计评审', now - 20 * MINUTE, now + 40 * MINUTE),
          ...(density === 'sparse'
            ? []
            : [
                timed('entry-joint', '联合讨论', now + 12 * MINUTE, now + 72 * MINUTE),
                timed('entry-client', '客户沟通', now + 12 * MINUTE, now + 52 * MINUTE),
                timed('entry-handoff', '交接同步', now + 2 * HOUR, now + 150 * MINUTE),
                timed('entry-overnight', '跨夜部署', now - 14 * HOUR, now + 2 * HOUR),
              ]),
        ];

  const taskNotifications: PanoramaNotification[] =
    density === 'empty'
      ? []
      : occurrences
          .filter((item) => item.status === 'Pending' || item.status === 'InProgress')
          .map((item) => {
            const plan = plans.find((candidate) => String(candidate.id) === String(item.planId));
            return notification({
              id: `notification-${item.id}`,
              title: plan?.name ?? '任务待处理',
              content:
                item.status === 'InProgress'
                  ? '当前任务正在进行，完成后会同步更新今日概览。'
                  : '任务仍在等待处理，完成后会同步更新通知计数。',
              type: 'Reminder',
              category: 'Task',
              importance: item.isOverdue ? 'Important' : 'Moderate',
              createdAt: at(now, Number(item.dueAt) - now - 5 * MINUTE),
              dueAt: Number(item.dueAt),
              owner: { type: 'task', id: String(item.id) },
              actions: null,
            });
          });

  const routineNotifications: PanoramaNotification[] =
    density === 'empty'
      ? []
      : routines
          .filter((item) => item.timingStatus === 'awaiting-completion')
          .map((item) =>
            notification({
              id: `notification-${item.routineId}`,
              title: item.title,
              content: item.description ?? '例程到点，等待确认完成。',
              type: 'Reminder',
              category: 'Reminder',
              importance: 'Moderate',
              createdAt: at(now, -12 * MINUTE),
              owner: { type: 'routine', id: item.routineId },
              actions: routineActions,
            }),
          );

  const generalNotifications: PanoramaNotification[] =
    density === 'full'
      ? [
          notification({
            id: 'notification-goal',
            title: '目标进度更新',
            content: '「发布 MemoFlow 1.0」已达到 100%。',
            type: 'Info',
            category: 'Goal',
            importance: 'Moderate',
            createdAt: at(now, -35 * MINUTE),
            isRead: true,
            readAt: at(now, -30 * MINUTE),
            needsAttention: false,
            navigationIntent: { route: '/goals', params: { goal: 'goal-release' } },
          }),
          notification({
            id: 'notification-system',
            title: '工作区扫描已完成',
            content: '知识工作区的 Git 变更已同步。',
            type: 'Info',
            category: 'System',
            importance: 'Minor',
            createdAt: at(now, -3 * HOUR),
            isRead: true,
            readAt: at(now, -2 * HOUR),
            needsAttention: false,
          }),
          notification({
            id: 'notification-review',
            title: '评审材料即将到期',
            content: '「提交评审材料」将在今天稍晚到期。',
            type: 'Reminder',
            category: 'Task',
            importance: 'Important',
            createdAt: at(now, -50 * MINUTE),
            needsAttention: true,
            owner: { type: 'task', id: 'occ-overdue' },
          }),
          notification({
            id: 'notification-ai',
            title: '知识问答草稿已保存',
            content: '可以从右侧知识工作区继续整理。',
            type: 'Info',
            category: 'System',
            importance: 'Minor',
            createdAt: at(now, -5 * HOUR),
            isRead: true,
            readAt: at(now, -4 * HOUR),
            needsAttention: false,
          }),
          notification({
            id: 'notification-team',
            title: '交接文档等待确认',
            content: '团队交接文档还有两项未核对。',
            type: 'Warning',
            category: 'Task',
            importance: 'Moderate',
            createdAt: at(now, -90 * MINUTE),
            needsAttention: true,
            owner: { type: 'task', id: 'occ-next' },
          }),
          notification({
            id: 'notification-handoff-doc',
            title: '交接文档待补充',
            content: '团队交接文档还缺一节运行手册。',
            type: 'Info',
            category: 'Task',
            importance: 'Moderate',
            createdAt: at(now, -110 * MINUTE),
            needsAttention: true,
          }),
          notification({
            id: 'notification-meeting-notes',
            title: '会议纪要待确认',
            content: '设计评审的结论还没有整理进知识库。',
            type: 'Info',
            category: 'System',
            importance: 'Minor',
            createdAt: at(now, -100 * MINUTE),
            needsAttention: true,
          }),
          notification({
            id: 'notification-routine-past',
            title: '久坐提醒',
            content: '已经连续久坐 50 分钟。',
            type: 'Reminder',
            category: 'Reminder',
            importance: 'Moderate',
            createdAt: at(now, -2 * HOUR),
            isRead: true,
            readAt: at(now, -110 * MINUTE),
            needsAttention: false,
          }),
        ]
      : [];

  const notifications = [
    ...routineNotifications,
    ...taskNotifications,
    ...generalNotifications,
  ].sort((left, right) => right.createdAt - left.createdAt);

  const vault = emptyVault(now);
  const vaultNotes: LocalVaultNoteSummaryDTO[] =
    density === 'empty'
      ? []
      : [
          {
            relativePath: 'notes/guard-rails-for-deep-work.md',
            knowledgeDocumentId: 'IKnowledgeDocumentId_panorama_1' as never,
            title: 'Guard rails for deep-work blocks',
            excerpt: 'Protect the first focus block of the day.',
            contentHash: 'hash-1',
            aliases: ['deep work'],
            tags: ['focus'],
            outgoingLinks: [],
            size: 2048,
            updatedAt: now - 20 * MINUTE,
          },
          {
            relativePath: 'reviews/2026-q4-architecture.md',
            knowledgeDocumentId: 'IKnowledgeDocumentId_panorama_2' as never,
            title: 'Quarterly architecture review',
            excerpt: 'Event contracts and delivery boundaries.',
            contentHash: 'hash-2',
            aliases: [],
            tags: ['architecture'],
            outgoingLinks: [],
            size: 4096,
            updatedAt: now - 3 * HOUR,
          },
          {
            relativePath: 'inbox/clip.md',
            knowledgeDocumentId: null,
            title: 'Clip',
            excerpt: 'A short captured idea.',
            contentHash: 'hash-3',
            aliases: [],
            tags: [],
            outgoingLinks: [],
            size: 512,
            updatedAt: now - DAY,
          },
          ...(density === 'sparse'
            ? []
            : [
                {
                  relativePath: 'notes/platform/architecture-notes.md',
                  knowledgeDocumentId: 'IKnowledgeDocumentId_panorama_3' as never,
                  title: 'Architecture notes',
                  excerpt: 'Long-form platform notes.',
                  contentHash: 'hash-4',
                  aliases: [],
                  tags: ['platform'],
                  outgoingLinks: [],
                  size: 8192,
                  updatedAt: now - 2 * DAY,
                },
                {
                  relativePath: 'notes/platform/architecture-notes-copy.md',
                  knowledgeDocumentId: null,
                  title: 'Architecture notes',
                  excerpt: 'A duplicate name in another folder.',
                  contentHash: 'hash-5',
                  aliases: [],
                  tags: [],
                  outgoingLinks: [],
                  size: 1024,
                  updatedAt: now - 2 * DAY - HOUR,
                },
              ]),
        ];

  const vaultChangeRows: LocalVaultGitChanges['changes'] =
    density === 'empty'
      ? []
      : [
          { relativePath: 'notes/guard-rails-for-deep-work.md', status: 'modified' as const },
          { relativePath: 'reviews/2026-q4-architecture.md', status: 'added' as const },
          { relativePath: 'inbox/clip.md', status: 'deleted' as const },
          ...(density === 'sparse'
            ? []
            : [
                {
                  relativePath: 'notes/platform/architecture-notes.md',
                  status: 'renamed' as const,
                },
                {
                  relativePath: 'notes/platform/architecture-notes-copy.md',
                  status: 'conflicted' as const,
                },
              ]),
        ];
  const vaultChanges: LocalVaultGitChanges = {
    bindingId: vault.changes.bindingId,
    state: 'ready',
    changes: vaultChangeRows,
    observedAt: now,
  };

  const conversations =
    density === 'empty'
      ? []
      : [
          conversation('conversation-design', 'AI 应用与产品设计趋势', now),
          conversation('conversation-release', '发布前的界面检查', now - 2 * HOUR),
          conversation('conversation-week', '本周开发计划', now - DAY),
          ...(density === 'sparse'
            ? []
            : [conversation('conversation-archive', '旧版本发布记录', now - 4 * DAY, 'Archived')]),
        ];

  return {
    identityId: 'panorama-local',
    now,
    goals,
    goalSummary,
    plans,
    occurrences,
    routines,
    entries,
    notifications,
    vault: vault.vault,
    vaultNotes,
    vaultChanges,
    conversations,
  };
}

function conversation(
  id: string,
  name: string,
  updatedAt: number,
  status: 'Active' | 'Archived' = 'Active',
): AIConversationClientDTO {
  return {
    id: id as AIConversationClientDTO['id'],
    identityId: 'panorama-local' as AIConversationClientDTO['identityId'],
    name,
    status,
    version: 1,
    createdAt: updatedAt - HOUR,
    updatedAt,
    deletedAt: null,
  };
}

function historyFor(id: string, now: number): AssistantRuntimeMessageView[] {
  return [
    {
      id: `${id}-user-1`,
      conversationId: id,
      role: 'user',
      content: '帮我把今天的安排整理成一份简洁的计划。',
      attachments: [],
      createdAt: now - 9 * MINUTE,
    },
    {
      id: `${id}-assistant-1`,
      conversationId: id,
      role: 'assistant',
      content:
        '今天的重点是发布预览和设计评审。建议先完成发布构建，再带着最新结果进入评审，最后留出一段不被打断的时间整理复盘记录。',
      attachments: [],
      createdAt: now - 8 * MINUTE,
    },
    {
      id: `${id}-user-2`,
      conversationId: id,
      role: 'user',
      content: '把逾期的那件事也放进提醒里。',
      attachments: [],
      createdAt: now - 5 * MINUTE,
    },
    {
      id: `${id}-assistant-2`,
      conversationId: id,
      role: 'assistant',
      content:
        '已把「提交评审材料」放进今日提醒。它现在显示在右侧概览与通知胶囊中，完成后两处会同步更新。',
      attachments: [],
      createdAt: now - 4 * MINUTE,
    },
  ];
}

export interface PanoramaPorts {
  account: AccountClientPort;
  label: LabelClientPort;
  goal: GoalClientPort;
  task: TaskClientPort;
  routine: RoutineClientPort;
  schedule: ScheduleClientPort;
  notification: NotificationClientPort;
  repository: RepositoryClientPort;
  setting: SettingClientPort;
  dataPortability: DataPortabilityClientPort;
  externalAgent: ExternalAgentClientPort;
  auth: CloudAuthClientPort;
  cloudAuth: CloudAuthDesktopClientPort;
  ai: AIClientPort;
  assistantRuntime: AssistantRuntimeClient;
  runtimeUsage: RuntimeUsageClient;
  workflowRuntime: WorkflowRuntimeClient;
  goalKnowledge: GoalKnowledgeClientPort;
}

class PanoramaUnsupportedCall extends Error {
  constructor(port: string, method: string) {
    super(`[AppShell panorama] ${port}.${method} is not part of the story scenario`);
    this.name = 'PanoramaUnsupportedCall';
  }
}

/** Typed port facade. Every unimplemented member throws instead of returning fake emptiness. */
function definePort<T extends object>(name: string, implementation: Partial<T>): T {
  return new Proxy(implementation as T, {
    get(target, property, receiver) {
      if (Reflect.has(target, property)) return Reflect.get(target, property, receiver);
      if (typeof property === 'symbol') return undefined;
      if (property === 'then' || property === 'toJSON') return undefined;
      return () => Promise.reject(new PanoramaUnsupportedCall(name, property));
    },
  });
}

function resultList<T>(items: T[]): Result<T[]> {
  return ok(items);
}

export function createPanoramaPorts(
  facts: PanoramaFacts,
  options: { onOwnerFactChanged: () => void },
): PanoramaPorts {
  const ownerChanged = () => options.onOwnerFactChanged();
  const attention = () => facts.notifications.filter((item) => item.needsAttention);
  const unread = () => facts.notifications.filter((item) => !item.isRead);

  const goalPort = definePort<GoalClientPort>('GoalClient', {
    getHomeSummary: async () => ok(facts.goalSummary),
    listGoals: async () =>
      ok({
        goals: facts.goals,
        pagination: {
          page: 1,
          pageSize: 100,
          total: facts.goals.length,
          hasMore: false,
          totalPages: 1,
        },
      }),
    getGoal: async (id) => {
      const item = facts.goals.find((goal) => String(goal.id) === id);
      return item ? ok(item) : fail({ code: 'NOT_FOUND', message: 'Panorama goal not found' });
    },
  });

  const taskPort = definePort<TaskClientPort>('TaskClient', {
    listPlans: async () => ok({ plans: facts.plans, total: facts.plans.length }),
    getPlan: async (id) => {
      const plan = facts.plans.find((item) => String(item.id) === id);
      return plan ? ok(plan) : fail({ code: 'NOT_FOUND', message: 'Panorama plan not found' });
    },
    listOccurrences: async () => resultList(facts.occurrences),
    listOccurrencesByDateRange: async (from, to, options) => {
      const includeOverdue = options?.includeOverdueOpen ?? false;
      return resultList(
        facts.occurrences.filter((item) => {
          const due = Number(item.dueAt);
          if (due >= from && due <= to) return true;
          return (
            includeOverdue &&
            item.isOverdue &&
            (item.status === 'Pending' || item.status === 'InProgress')
          );
        }),
      );
    },
    getOccurrence: async (id) => {
      const item = facts.occurrences.find((candidate) => String(candidate.id) === id);
      return item
        ? ok(item)
        : fail({ code: 'NOT_FOUND', message: 'Panorama occurrence not found' });
    },
    startOccurrence: async (id) =>
      updateOccurrence(id, (item) => ({
        ...item,
        status: 'InProgress',
        actualStartAt: Date.now(),
      })),
    completeOccurrence: async (id) =>
      updateOccurrence(id, (item) => ({
        ...item,
        status: 'Completed',
        result: {
          kind: 'Completed',
          recordedAt: Date.now(),
          actualDurationMinutes: null,
          note: null,
          rating: null,
        },
        updatedAt: Date.now(),
      })),
    uncompleteOccurrence: async (id) =>
      updateOccurrence(id, (item) => ({
        ...item,
        status: 'Pending',
        result: null,
        updatedAt: Date.now(),
      })),
    skipOccurrence: async (id) =>
      updateOccurrence(id, (item) => ({
        ...item,
        status: 'Skipped',
        result: { kind: 'Skipped', recordedAt: Date.now(), reason: null },
        updatedAt: Date.now(),
      })),
    setOccurrenceChecklistItem: async (id, request) =>
      updateOccurrence(id, (item) => ({
        ...item,
        checklistState: item.checklistState.map((entry) =>
          entry.definitionId === request.definitionId
            ? {
                ...entry,
                completed: request.completed,
                completedAt: request.completed ? Date.now() : null,
              }
            : entry,
        ),
        updatedAt: Date.now(),
      })),
    createPlan: async (request) => {
      const planId = `plan-created-${facts.plans.length + 1}`;
      const plan = taskPlan(planId, request.name, Date.now());
      facts.plans = [...facts.plans, plan];
      const newOccurrence = occurrence(
        `occ-created-${facts.occurrences.length + 1}`,
        planId,
        request.name,
        Date.now() + HOUR,
        'Pending',
        Date.now(),
      );
      facts.occurrences = [...facts.occurrences, newOccurrence];
      ownerChanged();
      return ok({ plan, occurrenceCount: 1, todayOccurrenceCreated: true });
    },
  });

  function updateOccurrence(
    id: string,
    update: (item: TaskOccurrenceClientDTO) => TaskOccurrenceClientDTO,
  ): Result<TaskOccurrenceClientDTO> {
    const index = facts.occurrences.findIndex((candidate) => String(candidate.id) === id);
    if (index < 0) return fail({ code: 'NOT_FOUND', message: 'Panorama occurrence not found' });
    const next = update(facts.occurrences[index]!);
    facts.occurrences = facts.occurrences.map((item, itemIndex) =>
      itemIndex === index ? next : item,
    );
    if (next.status === 'Completed' || next.status === 'Skipped') {
      for (const notification of facts.notifications) {
        if (notification.owner?.type === 'task' && notification.owner.id === id) {
          notification.needsAttention = false;
          notification.isRead = true;
          notification.readAt = Date.now();
        }
      }
    }
    ownerChanged();
    return ok(next);
  }

  const routinePort = definePort<RoutineClientPort>('RoutineClient', {
    getUpcomingOccurrences: async (input) =>
      ok({
        occurrences: facts.routines.filter((item) => {
          if (item.occurrenceAt < input.start || item.occurrenceAt > input.end) return false;
          return input.includeElapsed || item.occurrenceAt >= input.start;
        }),
      }),
    setTemporaryOverride: async (routineId, input) => {
      const until = input.snoozeUntil ?? Date.now() + 30 * MINUTE;
      facts.routines = facts.routines.map((item) =>
        item.routineId === routineId
          ? {
              ...item,
              occurrenceAt: until,
              timingStatus: 'scheduled',
              occurrenceKey: `${routineId}:snoozed:${until}`,
            }
          : item,
      );
      for (const notification of facts.notifications) {
        if (notification.owner?.type === 'routine' && notification.owner.id === routineId) {
          notification.needsAttention = false;
          notification.dueAt = until;
          notification.nextAttentionAt = until;
        }
      }
      ownerChanged();
      return ok({ routineId } as never);
    },
  });

  const schedulePort = definePort<ScheduleClientPort>('ScheduleClient', {
    getSchedulesByAccount: async () => ok(facts.entries),
    getSchedulesByTimeRange: async () => ok(facts.entries),
    getSchedule: async (id) => {
      const item = facts.entries.find((entry) => String(entry.id) === id);
      return item ? ok(item) : fail({ code: 'NOT_FOUND', message: 'Panorama schedule not found' });
    },
  });

  const notificationPort = definePort<NotificationClientPort>('NotificationClient', {
    findNotifications: async (params = {}) => {
      const limit = params.limit ?? 8;
      const page = params.page ?? 1;
      const visible = facts.notifications
        .filter((item) => {
          if (params.needsAttention && !item.needsAttention) return false;
          if (params.archiveState === 'active' && item.archivedAt) return false;
          if (params.archiveState === 'archived' && !item.archivedAt) return false;
          return true;
        })
        .sort((left, right) => right.createdAt - left.createdAt);
      const start = (page - 1) * limit;
      const nextAttentionAt = visible
        .map((item) => item.nextAttentionAt ?? item.dueAt ?? null)
        .filter((value): value is number => typeof value === 'number' && value > Date.now())
        .sort((left, right) => left - right)[0];
      return ok({
        notifications: visible.slice(start, start + limit),
        total: visible.length,
        page,
        pageSize: limit,
        hasMore: visible.length > start + limit,
        nextAttentionAt: nextAttentionAt ?? null,
        cleanupEligibleCount: 0,
      } as never);
    },
    getAttentionCount: async () =>
      ok({
        count: attention().length,
        nextAttentionAt:
          attention()
            .map((item) => item.dueAt ?? item.nextAttentionAt ?? null)
            .filter((value): value is number => typeof value === 'number' && value > Date.now())
            .sort((left, right) => left - right)[0] ?? null,
      }),
    getUnreadCount: async () => ok({ count: unread().length }),
    markAsRead: async (id) => {
      const item = facts.notifications.find((candidate) => String(candidate.id) === id);
      if (!item) return fail({ code: 'NOT_FOUND', message: 'Panorama notification not found' });
      item.isRead = true;
      item.readAt = Date.now();
      if (!item.actions) item.needsAttention = false;
      ownerChanged();
      return ok(item);
    },
    markAllAsRead: async () => {
      let count = 0;
      facts.notifications.forEach((item) => {
        if (!item.isRead) count += 1;
        item.isRead = true;
        item.readAt = Date.now();
        if (!item.actions) item.needsAttention = false;
      });
      ownerChanged();
      return ok({ count });
    },
    executeAction: async (input) => {
      const item = facts.notifications.find(
        (candidate) => String(candidate.id) === input.notificationId,
      );
      if (!item) return fail({ code: 'NOT_FOUND', message: 'Panorama notification not found' });
      if (input.actionKey === 'snooze') {
        const until = Date.now() + (input.snoozeDurationMs ?? 10 * MINUTE);
        item.dueAt = until;
        item.nextAttentionAt = until;
        item.needsAttention = false;
        if (item.owner?.type === 'routine') {
          facts.routines = facts.routines.map((routineItem) =>
            routineItem.routineId === item.owner!.id
              ? { ...routineItem, occurrenceAt: until, timingStatus: 'scheduled' }
              : routineItem,
          );
        }
      } else {
        item.needsAttention = false;
        item.isRead = true;
        item.readAt = Date.now();
        if (item.owner?.type === 'routine') {
          facts.routines = facts.routines.filter(
            (routineItem) => routineItem.routineId !== item.owner!.id,
          );
        }
      }
      ownerChanged();
      return ok({
        interaction: {
          id: `interaction-${input.notificationId}`,
          idempotencyKey: `panorama:${input.notificationId}:${input.actionKey}`,
          identityId: facts.identityId,
          notificationId: input.notificationId,
          actionKey: input.actionKey,
          actionKind: 'owner-command',
          occurredAt: Date.now(),
          outcome: 'accepted',
        },
        action: item.actions?.[0] ?? null,
      } as never);
    },
    cleanupResolvedNotifications: async () => ok({ deletedCount: 0 }),
  });

  const vaultNotes = () => facts.vaultNotes;
  const collectionItems = (): KnowledgeNoteCollectionItem[] =>
    vaultNotes().map((note) => ({
      sourceKind: 'LocalVault',
      bindingId: String(facts.vault.binding.id),
      knowledgeSpaceId: String(facts.vault.binding.knowledgeSpaceId),
      relativePath: note.relativePath,
      contentHash: note.contentHash,
      documentId: note.knowledgeDocumentId,
      title: note.title,
      updatedAt: note.updatedAt,
    }));
  const projectionNotes = (): KnowledgeNoteProjectionSummaryDTO[] =>
    vaultNotes().map((note) => ({
      id: `projection-${note.relativePath}`,
      connectionId: 'connection-panorama',
      knowledgeDocumentId: note.knowledgeDocumentId,
      relativePath: note.relativePath,
      title: note.title,
      contentHash: note.contentHash,
      updatedAt: note.updatedAt,
    }));

  const repositoryPort = definePort<RepositoryClientPort>('RepositoryClient', {
    getLocalVaultBinding: async () => ok(facts.vault),
    scanLocalVault: async (): Promise<Result<ScanLocalVaultRes>> =>
      ok({
        binding: facts.vault.binding,
        health: facts.vault.health,
        notes: vaultNotes(),
        scannedAt: Date.now(),
      }),
    listKnowledgeNotes: async () => ok({ items: collectionItems(), complete: true }),
    listKnowledgeNoteProjections: async () =>
      ok({ notes: projectionNotes(), total: projectionNotes().length, nextCursor: null }),
    getLocalVaultGitChanges: async () => ok(facts.vaultChanges),
    openLocalVaultInObsidian: async () => ok(undefined),
  });

  const aiPort = definePort<AIClientPort>('AIClient', {
    listProviders: async () => ok([]),
    listConversations: async (params = {}) => {
      const page = params.page ?? 1;
      const pageSize = params.pageSize ?? 20;
      const status = params.status ?? 'Active';
      const rows = facts.conversations.filter((item) => item.status === status);
      const start = (page - 1) * pageSize;
      return ok({
        data: rows.slice(start, start + pageSize),
        total: rows.length,
        page,
        pageSize,
      } as ConversationListRes);
    },
    getConversation: async (id) => {
      const item = facts.conversations.find((candidate) => String(candidate.id) === id);
      return item
        ? ok(item)
        : fail({ code: 'NOT_FOUND', message: 'Panorama conversation not found' });
    },
    updateConversation: async (id, request) => {
      const item = facts.conversations.find((candidate) => String(candidate.id) === id);
      if (!item) return fail({ code: 'NOT_FOUND', message: 'Panorama conversation not found' });
      if (request.name) item.name = request.name;
      return ok(item);
    },
    createConversation: async (request) => {
      const created = conversation(
        `conversation-${facts.conversations.length + 1}`,
        request.name,
        Date.now(),
      );
      facts.conversations = [created, ...facts.conversations];
      return ok(created);
    },
    deleteConversation: async (id) => {
      facts.conversations = facts.conversations.filter((item) => String(item.id) !== id);
      return ok(undefined);
    },
  });

  const assistantRuntime = definePort<AssistantRuntimeClient>('AssistantRuntime', {
    listAttention: async (ids) =>
      ids.map((conversationId) => ({
        conversationId,
        runtimeKind: 'builtin' as const,
        state: 'normal' as const,
        revision: 1,
        seenRevision: 1,
        runId: null,
        updatedAt: facts.now,
      })),
    acknowledgeAttention: async () => true,
    listMessages: async (id) => ({
      conversationId: id,
      messages: historyFor(id, facts.now),
      incomplete: false,
    }),
    listAskUserSuspensions: async () => [],
    deleteConversation: async () => true,
    cancelRun: async () => false,
  });

  const runtimeUsage = definePort<RuntimeUsageClient>('RuntimeUsage', {
    get: async () => ({
      promptTokens: 1280,
      completionTokens: 640,
      totalTokens: 1920,
      executionCount: 2,
    }),
  });

  const workflowRuntime = definePort<WorkflowRuntimeClient>('WorkflowRuntime', {
    list: async () => [],
    get: async () => null,
  });

  const accountPort = definePort<AccountClientPort>('AccountClient', {
    getMyAvatarMeta: async () => ok({ updatedAt: null }),
    downloadMyAvatar: async () =>
      fail({ code: 'NOT_FOUND', message: 'Panorama account has no remote avatar' }),
    getMyProfile: async () =>
      ok({
        account: {
          id: 'panorama-local' as never,
          status: 'Active',
          profile: {
            nickname: '林舟',
            realName: 'Lin Zhou',
            avatarUrl: null,
            bio: '用 MemoFlow 整理工作与知识。',
            gender: 'PreferNotToSay',
            birthday: null,
          },
          createdAt: facts.now - 90 * DAY,
          updatedAt: facts.now,
          closedAt: null,
        },
        cloudIdentity: null,
      } as never),
  });

  const labelPort = definePort<LabelClientPort>('LabelClient', {
    listLabels: async () =>
      ok([
        {
          id: 'label-focus' as never,
          name: 'focus',
          color: '#8b5cf6',
          createdAt: facts.now,
          updatedAt: facts.now,
        },
      ]),
    createLabel: async (request) =>
      ok({
        id: 'label-created' as never,
        name: request.name,
        color: '#64748b',
        createdAt: facts.now,
        updatedAt: facts.now,
      }),
  });

  return {
    account: accountPort,
    label: labelPort,
    goal: goalPort,
    task: taskPort,
    routine: routinePort,
    schedule: schedulePort,
    notification: notificationPort,
    repository: repositoryPort,
    setting: definePort<SettingClientPort>('SettingClient', {}),
    dataPortability: definePort<DataPortabilityClientPort>('DataPortability', {}),
    externalAgent: definePort<ExternalAgentClientPort>('ExternalAgent', {}),
    auth: definePort<CloudAuthClientPort>('CloudAuthClient', {}),
    cloudAuth: definePort<CloudAuthDesktopClientPort>('DesktopCloudAuth', {}),
    ai: aiPort,
    assistantRuntime,
    runtimeUsage,
    workflowRuntime,
    goalKnowledge: definePort<GoalKnowledgeClientPort>('GoalKnowledgeClient', {}),
  };
}

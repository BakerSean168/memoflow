import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { provide, ref } from 'vue';
import { useNotificationUiHost } from '../notification-ui-host';
import { SERVER_STATE_IDENTITY_SCOPE_KEY } from '@notification-ui-test-host/platform/server-state';
import { NOTIFICATION_SERVICE_KEY } from '@notification-ui-test-host/di/keys';
import type { NotificationClientPort } from '@memoflow/notification-client';
import type { NotificationClientDTO } from '@memoflow/notification-contracts';
import NotificationCapsulePreview from './NotificationCapsulePreview.vue';

const now = Date.now();
const minutesAgo = new Date(now - 12 * 60_000).toISOString();
const hourAgo = new Date(now - 3_600_000).toISOString();
const dayAgo = new Date(now - 86_400_000).toISOString();

function mockNotification(overrides: Record<string, unknown> = {}): NotificationClientDTO {
  return {
    id: 'notification-1',
    identityId: 'identity-1',
    title: '任务即将到期',
    content: '「完成季度架构评审材料」将在 2 小时后到期。',
    type: 'Task',
    category: 'Task',
    importance: 'Important',
    isRead: false,
    readAt: null,
    status: 'Delivered',
    actions: null,
    metadata: null,
    version: 1,
    createdAt: hourAgo,
    updatedAt: hourAgo,
    deletedAt: null,
    notificationChannels: null,
    ...overrides,
  } as unknown as NotificationClientDTO;
}

const overviewActions = [
  {
    kind: 'owner-command',
    actionKey: 'complete',
    commandKey: 'routine.complete',
    labelKey: 'notification.action.complete',
    owner: { type: 'routine', id: 'routine-1' },
  },
  {
    kind: 'owner-command',
    actionKey: 'snooze',
    commandKey: 'routine.snooze',
    labelKey: 'notification.action.snooze10m',
    owner: { type: 'routine', id: 'routine-1' },
  },
];

const notifications = [
  mockNotification({
    id: 'notification-1',
    title: '起身活动提醒',
    content: '已经连续久坐 50 分钟，起来走走吧。',
    type: 'Reminder',
    category: 'Reminder',
    importance: 'Moderate',
    createdAt: minutesAgo,
    updatedAt: minutesAgo,
    actions: overviewActions,
  }),
  mockNotification({ id: 'notification-2', createdAt: hourAgo, updatedAt: hourAgo }),
  mockNotification({
    id: 'notification-3',
    title: '目标进度里程碑',
    content: '恭喜！年度目标「技术能力提升」已达成 90%。',
    type: 'Goal',
    category: 'Goal',
    importance: 'Moderate',
    isRead: true,
    readAt: hourAgo,
    status: 'Read',
    createdAt: dayAgo,
    updatedAt: dayAgo,
  }),
  mockNotification({
    id: 'notification-4',
    title: '系统升级完成',
    content: 'MemoFlow v0.23.0 已成功部署，包含多项性能优化。',
    type: 'System',
    category: 'System',
    importance: 'Minor',
    isRead: true,
    readAt: dayAgo,
    status: 'Read',
    createdAt: dayAgo,
    updatedAt: dayAgo,
  }),
];

type Scenario =
  | 'Default'
  | 'AllRead'
  | 'Empty'
  | 'AllResolved'
  | 'LongContent'
  | 'ManyRowsNarrowViewport'
  | 'Loading'
  | 'Refreshing'
  | 'ErrorRetry'
  | 'CachedRefreshError'
  | 'CountFailure'
  | 'MarkReadAndOwnerActions'
  | 'ActionBusyRejectedAndFailure'
  | 'SnoozedUntilDue'
  | 'NoIdentity'
  | 'AccessDenied'
  | 'IdentityChange';

function renderScenario(scenario: Scenario) {
  return {
    components: { NotificationCapsulePreview },
    setup() {
      const notificationHost = useNotificationUiHost();
      const runtime = notificationHost.useServerStateRuntime();
      runtime.queryClient.clear();
      const identity = ref(scenario === 'NoIdentity' ? '' : 'storybook');
      provide(SERVER_STATE_IDENTITY_SCOPE_KEY, () => identity.value);
      const mountedAt = Date.now();
      const items = Array.from({ length: 12 }, (_, index) =>
        mockNotification({
          ...notifications[index % 4],
          id: `notification-${index}`,
          identityId: 'storybook',
          createdAt: new Date(mountedAt - (index + 1) * 60_000).toISOString(),
          isRead: index % 4 === 0,
          needsAttention: true,
          actions: index % 4 === 0 ? overviewActions : null,
        }),
      );
      if (scenario === 'Empty') items.splice(0);
      if (scenario === 'AllRead')
        items.splice(0, items.length, ...items.filter((item) => item.actions));
      if (scenario === 'AllResolved')
        items.forEach((item) => {
          item.isRead = true;
          item.needsAttention = false;
        });
      if (scenario === 'LongContent' || scenario === 'ManyRowsNarrowViewport') {
        items.forEach((item) => {
          item.title = '周报汇总：本周完成事项与下周计划及跨团队架构评审材料准备';
          item.content =
            '本周完成事件契约评审、可靠性验证和三个交付面的回归；下周补充告警阈值，完成架构文档校对与发布。'.repeat(
              3,
            );
        });
      }
      const due = new Map<string, number>();
      if (scenario === 'SnoozedUntilDue') {
        items.splice(1);
        due.set(String(items[0].id), mountedAt + 8000);
      }
      let listCalls = 0;
      let actionCalls = 0;
      let attentionCalls = 0;
      let unreadCalls = 0;
      const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      const failure = (code = 'NETWORK_ERROR') => ({
        ok: false as const,
        error: { code, message: 'Story: 请求失败，请重试' },
      });
      const snapshot = (
        params: { needsAttention?: boolean; limit?: number; page?: number } = {},
      ) => {
        const visible = items.filter((item) => {
          const wake = due.get(String(item.id));
          const attention = wake
            ? wake <= Date.now()
            : item.actions
              ? item.needsAttention
              : !item.isRead;
          return !params.needsAttention || attention;
        });
        const limit = params.limit ?? 8;
        const page = params.page ?? 1;
        return {
          notifications: visible.slice((page - 1) * limit, page * limit),
          total: visible.length,
          page,
          pageSize: limit,
          hasMore: visible.length > page * limit,
          nextAttentionAt:
            [...due.values()].filter((time) => time > Date.now()).sort((a, b) => a - b)[0] ?? null,
          cleanupEligibleCount: 0,
        };
      };
      if (scenario === 'Refreshing' || scenario === 'CachedRefreshError') {
        const params = notificationHost.canonicalizeNotificationListQuery({
          page: 1,
          limit: 8,
          needsAttention: true,
          archiveState: 'active',
        });
        runtime.queryClient.setQueryData(
          notificationHost.notificationQueryKeys.list(identity.value, params),
          scenario === 'CachedRefreshError'
            ? { ...snapshot(params), notifications: [], total: 0, hasMore: false }
            : snapshot(params),
          { updatedAt: 1 },
        );
      }
      const service = {
        findNotifications: async (params = {}) => {
          const call = ++listCalls;
          const scope = identity.value;
          const response = structuredClone(snapshot(params));
          if (scenario === 'Loading') await wait(60000);
          if (scenario === 'Refreshing') await wait(8000);
          if (scenario === 'IdentityChange' && scope === 'storybook') await wait(6000);
          if (scenario === 'AccessDenied') return failure('FORBIDDEN');
          if ((scenario === 'ErrorRetry' || scenario === 'CachedRefreshError') && call <= 4)
            return failure();
          return { ok: true, data: response };
        },
        getAttentionCount: async () =>
          scenario === 'CountFailure' && ++attentionCalls <= 4
            ? failure()
            : {
                ok: true,
                data: {
                  count: snapshot({ needsAttention: true }).total,
                  nextAttentionAt: snapshot({ needsAttention: true }).nextAttentionAt,
                },
              },
        getUnreadCount: async () =>
          scenario === 'CountFailure' && ++unreadCalls <= 4
            ? failure()
            : { ok: true, data: { count: items.filter((item) => !item.isRead).length } },
        markAsRead: async (id: string) => {
          const item = items.find((item) => String(item.id) === id)!;
          item.isRead = true;
          item.readAt = Date.now();
          if (!item.actions) item.needsAttention = false;
          return { ok: true, data: { ...item } };
        },
        executeAction: async (input: {
          notificationId: string;
          actionKey: string;
          snoozeDurationMs?: number;
        }) => {
          const call = ++actionCalls;
          await wait(1500);
          if (scenario === 'ActionBusyRejectedAndFailure' && call === 2) return failure();
          const rejected = scenario === 'ActionBusyRejectedAndFailure' && call === 1;
          const item = items.find((item) => String(item.id) === input.notificationId)!;
          if (!rejected) {
            if (input.actionKey === 'snooze')
              due.set(input.notificationId, Date.now() + (input.snoozeDurationMs ?? 10000));
            else {
              item.needsAttention = false;
              item.isRead = true;
            }
          }
          return {
            ok: true,
            data: {
              interaction: {
                id: `interaction-${call}`,
                idempotencyKey: `story-${call}`,
                identityId: identity.value,
                notificationId: input.notificationId,
                actionKey: input.actionKey,
                actionKind: 'owner-command',
                occurredAt: Date.now(),
                outcome: rejected ? 'rejected' : 'accepted',
              },
              action: overviewActions.find((action) => action.actionKey === input.actionKey),
            },
          };
        },
      } as unknown as NotificationClientPort;
      provide(NOTIFICATION_SERVICE_KEY, service);
      const switchIdentity = () => {
        identity.value = 'storybook-next';
        items.forEach((item) => {
          item.title = '新身份通知';
          item.identityId = 'storybook-next' as typeof item.identityId;
        });
      };
      return { scenario, switchIdentity };
    },
    template: `<div :style="{ width: scenario === 'ManyRowsNarrowViewport' ? '320px' : '480px', maxWidth: 'calc(100vw - 16px)' }"><button v-if="scenario === 'IdentityChange'" @click="switchIdentity">切换身份（旧请求延迟 6 秒）</button><NotificationCapsulePreview /></div>`,
  };
}

const meta = {
  title: 'Business/Notification/NotificationCapsulePreview',
  component: NotificationCapsulePreview,
  parameters: { layout: 'padded' },
} satisfies Meta<typeof NotificationCapsulePreview>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = { render: () => renderScenario('Default') };
export const AllRead: Story = { render: () => renderScenario('AllRead') };
export const Empty: Story = { render: () => renderScenario('Empty') };
export const AllResolved: Story = { render: () => renderScenario('AllResolved') };
export const LongContent: Story = { render: () => renderScenario('LongContent') };
export const ManyRowsNarrowViewport: Story = {
  render: () => renderScenario('ManyRowsNarrowViewport'),
};
export const Loading: Story = { render: () => renderScenario('Loading') };
export const Refreshing: Story = { render: () => renderScenario('Refreshing') };
export const ErrorRetry: Story = { render: () => renderScenario('ErrorRetry') };
export const CachedRefreshError: Story = { render: () => renderScenario('CachedRefreshError') };
export const CountFailure: Story = { render: () => renderScenario('CountFailure') };
export const MarkReadAndOwnerActions: Story = {
  render: () => renderScenario('MarkReadAndOwnerActions'),
};
export const ActionBusyRejectedAndFailure: Story = {
  render: () => renderScenario('ActionBusyRejectedAndFailure'),
};
export const SnoozedUntilDue: Story = { render: () => renderScenario('SnoozedUntilDue') };
export const NoIdentity: Story = { render: () => renderScenario('NoIdentity') };
export const AccessDenied: Story = { render: () => renderScenario('AccessDenied') };
export const IdentityChange: Story = { render: () => renderScenario('IdentityChange') };

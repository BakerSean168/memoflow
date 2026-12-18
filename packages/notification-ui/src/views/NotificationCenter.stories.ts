import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { provide, onBeforeUnmount } from 'vue';
import { expect, waitFor, within } from 'storybook/test';
import type {
  NotificationClientDTO,
  NotificationActionIntent,
} from '@memoflow/notification-contracts';
import type { NotificationClientPort } from '@memoflow/notification-client';
import NotificationListPage from './NotificationListPage.vue';
import NotificationCapsulePreview from '../components/NotificationCapsulePreview.vue';
import { useNotificationUiHost } from '../notification-ui-host';
import { useNotificationStore } from '../stores/notification-store';

const now = Date.now();
const ownerActions = (id: string): NotificationActionIntent[] => [
  {
    kind: 'owner-command',
    actionKey: 'complete',
    commandKey: 'routine.complete',
    labelKey: 'notification.action.complete',
    owner: { type: 'routine-occurrence', id },
  },
  {
    kind: 'owner-command',
    actionKey: 'snooze-10m',
    commandKey: 'routine.snooze',
    labelKey: 'notification.action.snooze10m',
    owner: { type: 'routine-occurrence', id },
  },
];
function row(
  id: string,
  title: string,
  content: string,
  overrides: Partial<NotificationClientDTO> = {},
): NotificationClientDTO {
  return {
    id,
    identityId: 'storybook-notifications',
    title,
    content,
    type: 'Reminder',
    category: 'Reminder',
    importance: 'Moderate',
    isRead: false,
    needsAttention: true,
    nextAttentionAt: null,
    readAt: null,
    actions: null,
    workflowKey: 'routine.intervention',
    relatedEntityType: 'Routine',
    relatedEntityId: id,
    createdAt: now - 300000,
    updatedAt: now,
    deletedAt: null,
    archivedAt: null,
    version: 1,
    ...overrides,
  } as NotificationClientDTO;
}
function initialRows() {
  return [
    row('stand', '起身活动', '起身、换个姿势并短暂走动，再回到当前工作。', {
      actions: ownerActions('stand'),
    }),
    row('eyes', '20-20-20', '暂停近距离用眼，短暂远眺，让眼睛休息一下。', {
      isRead: true,
      actions: ownerActions('eyes'),
      createdAt: now - 600000,
    }),
    row('sleep', '睡前准备', '开始晚间放松流程，逐步减少刺激性活动。', {
      isRead: true,
      needsAttention: false,
      nextAttentionAt: now + 3600000,
      createdAt: now - 1200000,
    }),
    row('update', 'MemoFlow 更新完成', '新版已安装，可以继续使用。', {
      workflowKey: 'system.update',
      type: 'Info',
      category: 'System',
      relatedEntityType: null,
      relatedEntityId: null,
      createdAt: now - 1800000,
    }),
    row('done', '起身活动', '已执行本次活动。', {
      isRead: true,
      needsAttention: false,
      createdAt: now - 3600000,
    }),
    row('history', '系统维护完成', '所有服务已恢复正常。', {
      isRead: true,
      needsAttention: false,
      workflowKey: 'system.update',
      type: 'Info',
      category: 'System',
      relatedEntityType: null,
      relatedEntityId: null,
      createdAt: now - 86400000,
    }),
  ];
}
function renderInbox(capsule = false, narrow = false) {
  return {
    components: { NotificationListPage, NotificationCapsulePreview },
    setup() {
      const notificationHost = useNotificationUiHost();
      let items = initialRows();
      const store = useNotificationStore();
      const priorFilter = store.filter;
      store.setFilter('all');
      const runtime = notificationHost.useServerStateRuntime();
      const identity = notificationHost.useServerStateIdentityScope()();
      runtime.queryClient.removeQueries({
        queryKey: notificationHost.notificationQueryKeys.identity(identity),
      });
      onBeforeUnmount(() => {
        store.setFilter(priorFilter);
        runtime.queryClient.removeQueries({
          queryKey: notificationHost.notificationQueryKeys.identity(identity),
        });
      });
      const eligible = (item: NotificationClientDTO) =>
        item.isRead && item.needsAttention === false && item.nextAttentionAt == null;
      const read = (item: NotificationClientDTO) => ({
        ...item,
        isRead: true,
        readAt: now,
        needsAttention: item.actions?.some((a) => a.kind === 'owner-command')
          ? item.needsAttention
          : false,
      });
      const ok = <T>(data: T) => ({ ok: true as const, data });
      const service = {
        findNotifications: async (
          query: {
            needsAttention?: boolean;
            page?: number;
            limit?: number;
          } = {},
        ) => {
          const visible = items.filter((item) => !query.needsAttention || item.needsAttention);
          const page = query.page ?? 1,
            pageSize = query.limit ?? 20;
          return ok({
            notifications: visible.slice((page - 1) * pageSize, page * pageSize),
            total: visible.length,
            page,
            pageSize,
            hasMore: page * pageSize < visible.length,
            cleanupEligibleCount: items.filter(eligible).length,
            nextAttentionAt: null,
          });
        },
        getUnreadCount: async () => ok({ count: items.filter((item) => !item.isRead).length }),
        getAttentionCount: async () =>
          ok({
            count: items.filter((item) => item.needsAttention).length,
            nextAttentionAt: null,
          }),
        markAllAsRead: async () => {
          const count = items.filter((item) => !item.isRead).length;
          items = items.map(read);
          return ok({ count });
        },
        markAsRead: async (id: string) => {
          items = items.map((item) => (String(item.id) === id ? read(item) : item));
          return ok(items.find((item) => String(item.id) === id));
        },
        cleanupResolvedNotifications: async () => {
          const count = items.filter(eligible).length;
          items = items.filter((item) => !eligible(item));
          return ok({ deletedCount: count });
        },
        executeAction: async (input: {
          notificationId: string;
          actionKey: string;
          snoozeDurationMs?: number;
        }) => {
          const snooze = input.actionKey.startsWith('snooze');
          items = items.map((item) =>
            String(item.id) === input.notificationId
              ? {
                  ...item,
                  isRead: true,
                  needsAttention: false,
                  actions: null,
                  nextAttentionAt: snooze ? Date.now() + (input.snoozeDurationMs ?? 600000) : null,
                }
              : item,
          );
          return ok({ interaction: { outcome: 'accepted' } });
        },
      } as unknown as NotificationClientPort;
      provide(notificationHost.NOTIFICATION_SERVICE_KEY, service);
      return { capsule, narrow };
    },
    template:
      '<div class="@container/panel bg-background text-foreground" :style="{ height: \'100dvh\', maxWidth: narrow ? \'420px\' : undefined, margin: \'auto\' }"><div v-if="capsule" style="width: 360px; max-width: 100%; padding: 12px"><NotificationCapsulePreview /></div><NotificationListPage v-else /></div>',
  };
}
const meta = {
  title: 'Business/Notification/NotificationCenter',
  component: NotificationListPage,
  parameters: { layout: 'fullscreen' },
  globals: { theme: 'dark', locale: 'zh-CN' },
} satisfies Meta<typeof NotificationListPage>;
export default meta;
type Story = StoryObj<typeof meta>;
export const FullInbox: Story = {
  render: () => renderInbox(),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findByTestId('notification-cleanup')).toBeVisible();
    await expect(await canvas.findAllByTestId('notification-item')).toHaveLength(6);
  },
};
export const NarrowInbox: Story = { render: () => renderInbox(false, true) };
export const Capsule: Story = { render: () => renderInbox(true) };

/** Separate interaction regression; the normal preview retains its initial six rows. */
export const CleanupFlow: Story = {
  render: () => renderInbox(),
  play: async ({ canvasElement, userEvent }) => {
    const canvas = within(canvasElement);
    await expect(await canvas.findAllByTestId('notification-item')).toHaveLength(6);
    await userEvent.click(await canvas.findByTestId('notification-cleanup'));
    const body = within(canvasElement.ownerDocument.body);
    const confirm = await body.findByTestId('notification-cleanup-confirm');
    await expect(confirm).toBeEnabled();
    await userEvent.click(confirm);
    await waitFor(async () => {
      const rows = canvas.getAllByTestId('notification-item');
      await expect(rows.map((row) => row.getAttribute('data-notification-id'))).toEqual([
        'stand',
        'eyes',
        'sleep',
        'update',
      ]);
      await expect(canvas.getByTestId('notification-cleanup')).toBeDisabled();
    });
  },
};

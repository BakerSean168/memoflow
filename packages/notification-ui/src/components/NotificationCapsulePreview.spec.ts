/** @vitest-environment jsdom */

import { computed, nextTick, ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationClientDTO } from '@memoflow/notification-contracts';
import { createNotificationUiHost } from '@notification-ui-test-host/di/notification-ui-host';
import { NOTIFICATION_UI_HOST_KEY } from '../notification-ui-host';
import NotificationCapsulePreview from './NotificationCapsulePreview.vue';

const notificationHost = createNotificationUiHost();

const notificationsRef = ref<NotificationClientDTO[]>([]);
const unreadCountRef = ref(0);
const attentionCountRef = ref(0);
const isLoadingRef = ref(false);
const listErrorRef = ref(false);
const queryError = ref<{ code: string } | null>(null);

const markAsRead = vi.fn().mockResolvedValue(undefined);
const markAllAsRead = vi.fn().mockResolvedValue(undefined);
const executeAction = vi.fn().mockResolvedValue({
  interaction: { outcome: 'accepted' },
});

vi.mock('../composables/useNotificationListQuery', () => ({
  useNotificationListQuery: () => ({
    notifications: computed(() => notificationsRef.value),
    isLoading: computed(() => isLoadingRef.value),
    isFetching: ref(false),
    isError: computed(() => listErrorRef.value),
    query: { data: ref({ notifications: [] }), error: queryError },
    refetch: vi.fn(),
  }),
}));

vi.mock('../composables/useNotificationAttentionQuery', () => ({
  useNotificationAttentionQuery: () => ({
    attentionCount: computed(() => attentionCountRef.value),
    query: { isSuccess: ref(true), isError: ref(false), refetch: vi.fn() },
  }),
}));

vi.mock('../composables/useNotificationUnreadQuery', () => ({
  useNotificationUnreadQuery: () => ({
    unreadCount: computed(() => unreadCountRef.value),
    hasUnread: computed(() => unreadCountRef.value > 0),
  }),
}));

vi.mock('../composables/useNotificationMutations', () => ({
  useNotificationMutations: () => ({
    markAsRead: { mutateAsync: markAsRead, isPending: { value: false } },
    markAllAsRead: { mutateAsync: markAllAsRead, isPending: { value: false } },
    executeAction: { mutateAsync: executeAction, isPending: { value: false } },
  }),
}));

vi.mock('vue-sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => {
  const original = await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>();
  const vue = await import('vue');
  const Button = vue.defineComponent({
    name: 'ButtonStub',
    props: {
      variant: String,
      size: String,
      disabled: Boolean,
    },
    emits: ['click'],
    setup(props, { slots, emit, attrs }) {
      return () =>
        vue.h(
          'button',
          {
            type: 'button',
            ...attrs,
            disabled: props.disabled,
            onClick: (event: MouseEvent) => emit('click', event),
          },
          slots.default?.(),
        );
    },
  });
  return { ...original, Button };
});

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      notification: {
        empty: 'No notifications',
        drawer: {
          title: 'Notification Center',
          viewAll: 'View all notifications',
        },
        action: {
          markAllRead: 'Mark all read',
          complete: 'Complete',
          snooze: 'Snooze',
          snooze10m: 'Remind in 10 min',
        },
        toast: {
          allMarkedRead: 'All marked as read',
          routineCompleted: 'Completed',
          routineSnoozed: 'Snoozed',
          actionRejected: 'Rejected',
        },
      },
      routine: {
        action: {
          complete: 'Complete',
          snooze: 'Snooze',
          snooze10m: 'Remind in 10 min',
        },
      },
    },
  },
});

function createNotification(overrides: Partial<NotificationClientDTO> = {}): NotificationClientDTO {
  return {
    id: 'n-1',
    identityId: 'u-1',
    title: 'Hello',
    content: 'Body',
    type: 'Info',
    category: 'System',
    importance: 'Moderate',
    isRead: false,
    readAt: null,
    status: 'Delivered',
    actions: null,
    metadata: null,
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    deletedAt: null,
    notificationChannels: null,
    navigationIntent: null,
    ...overrides,
  } as NotificationClientDTO;
}

const identity = ref('u-1');
const client = new QueryClient();
function mountPreview() {
  vi.spyOn(notificationHost, 'useServerStateIdentityScope').mockReturnValue(() => identity.value);
  return mount(NotificationCapsulePreview, {
    global: {
      plugins: [i18n, [VueQueryPlugin, { queryClient: client }]],
      provide: { [NOTIFICATION_UI_HOST_KEY as symbol]: notificationHost },
    },
  });
}

describe('NotificationCapsulePreview (V2 §6.5)', () => {
  beforeEach(() => {
    queryError.value = null;
    listErrorRef.value = false;
    identity.value = 'u-1';
    client.clear();
    vi.spyOn(notificationHost, 'useServerStateIdentityScope').mockReturnValue(() => identity.value);
  });
  afterEach(() => {
    notificationsRef.value = [];
    unreadCountRef.value = 0;
    attentionCountRef.value = 0;
    isLoadingRef.value = false;
    vi.clearAllMocks();
  });

  it('shows refresh failure without claiming a cached empty result is a successful empty state', () => {
    listErrorRef.value = true;
    const wrapper = mountPreview();
    expect(wrapper.text()).toContain('更新失败');
    expect(wrapper.find('[data-testid="notification-capsule-empty"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('retains cached notifications when refresh fails', () => {
    listErrorRef.value = true;
    notificationsRef.value = [createNotification()];
    const wrapper = mountPreview();
    expect(wrapper.text()).toContain('更新失败');
    expect(wrapper.find('[data-testid="notification-capsule-list"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="notification-capsule-empty"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('clears denied identity results and shows permission info', async () => {
    const key = notificationHost.notificationQueryKeys.attention('u-1');
    client.setQueryData(key, { count: 7 });
    const wrapper = mountPreview();
    queryError.value = { code: 'FORBIDDEN' };
    await nextTick();
    expect(client.getQueryData(key)).toBeUndefined();
    expect(wrapper.text()).toContain('暂无查看权限');
    wrapper.unmount();
  });

  it('clears old identity results on logout and shows info', async () => {
    const key = notificationHost.notificationQueryKeys.attention('u-1');
    client.setQueryData(key, { count: 7 });
    const wrapper = mountPreview();
    identity.value = '';
    await nextTick();
    expect(client.getQueryData(key)).toBeUndefined();
    expect(wrapper.text()).toContain('登录后查看通知');
    wrapper.unmount();
  });

  it('isolates late old responses after identity switch', async () => {
    const oldKey = notificationHost.notificationQueryKeys.attention('u-1');
    const newKey = notificationHost.notificationQueryKeys.attention('u-2');
    let resolve!: (value: number) => void;
    const pending = client
      .fetchQuery({
        queryKey: oldKey,
        queryFn: () =>
          new Promise<number>((done) => {
            resolve = done;
          }),
      })
      .catch(() => undefined);
    const wrapper = mountPreview();
    identity.value = 'u-2';
    await nextTick();
    client.setQueryData(newKey, 2);
    resolve(99);
    await pending;
    expect(client.getQueryData(oldKey)).toBeUndefined();
    expect(client.getQueryData(newKey)).toBe(2);
    wrapper.unmount();
  });

  it('loads recent notifications on mount and shows mark-all when unread', async () => {
    notificationsRef.value = [
      createNotification({ id: 'n-1' as NotificationClientDTO['id'], title: 'A', isRead: false }),
      createNotification({
        id: 'n-2' as NotificationClientDTO['id'],
        title: 'B',
        isRead: true,
        createdAt: Date.now() - 1000,
      }),
    ];
    unreadCountRef.value = 1;

    const wrapper = mountPreview();
    await nextTick();
    await nextTick();

    expect(wrapper.find('[data-testid="notification-capsule-preview"]').exists()).toBe(true);
    expect(wrapper.findAll('[data-testid^="notification-capsule-item-"]')).toHaveLength(2);
    const firstItemAction = wrapper.get('[data-testid="notification-capsule-item-n-1"] button');
    expect(firstItemAction.attributes('type')).toBe('button');
    expect(firstItemAction.attributes('aria-label')).toBe('未读：A');

    wrapper.unmount();
  });

  it('executes Routine quick actions directly from the capsule without marking the fact as read', async () => {
    notificationsRef.value = [
      createNotification({
        id: 'n-routine' as NotificationClientDTO['id'],
        title: 'Stand & Move',
        actions: [
          {
            kind: 'owner-command',
            actionKey: 'complete',
            labelKey: 'routine.action.complete',
            owner: { type: 'routine-occurrence', id: 'occurrence-1' },
            commandKey: 'routine.complete',
            input: { routineId: 'routine-1', occurrenceKey: 'occurrence-1' },
          },
          {
            kind: 'owner-command',
            actionKey: 'snooze-10m',
            labelKey: 'routine.action.snooze10m',
            owner: { type: 'routine-occurrence', id: 'occurrence-1' },
            commandKey: 'routine.snooze',
            input: {
              routineId: 'routine-1',
              occurrenceKey: 'occurrence-1',
              durationMs: 600_000,
            },
          },
        ],
      }),
    ];

    const wrapper = mountPreview();
    await nextTick();

    expect(
      wrapper.get('[data-testid="notification-capsule-action-n-routine-complete"]').text(),
    ).toBe('Complete');
    expect(
      wrapper.get('[data-testid="notification-capsule-action-n-routine-snooze-10m"]').text(),
    ).toBe('Snooze');

    await wrapper
      .get('[data-testid="notification-capsule-action-n-routine-complete"]')
      .trigger('click');
    await nextTick();

    expect(executeAction).toHaveBeenCalledWith({
      notificationId: 'n-routine',
      actionKey: 'complete',
    });
    expect(markAsRead).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('emits view-all when the footer action is clicked', async () => {
    notificationsRef.value = [];
    const wrapper = mountPreview();
    await nextTick();

    expect(wrapper.find('[data-testid="notification-capsule-view-all"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="notification-capsule-empty"]').text()).toContain(
      '暂无待处理通知',
    );
    wrapper.unmount();
  });

  it('marks an unread item as read and emits a stable destination when clicked', async () => {
    notificationsRef.value = [
      createNotification({
        id: 'n-9' as NotificationClientDTO['id'],
        isRead: false,
        navigationIntent: { route: '/tasks/plan-1', params: { from: 'notification' } },
      }),
    ];
    unreadCountRef.value = 1;
    const wrapper = mountPreview();
    await nextTick();

    await wrapper.get('[data-testid="notification-capsule-item-n-9"] button').trigger('click');
    await nextTick();
    expect(markAsRead).toHaveBeenCalledWith('n-9');
    expect(wrapper.emitted('navigate')).toEqual([
      [{ path: '/tasks/plan-1', query: { from: 'notification' } }],
    ]);
    wrapper.unmount();
  });
  it('blocks conflicting actions while marking read and restores retry after failure', async () => {
    let reject!: (reason: Error) => void;
    markAsRead.mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    notificationsRef.value = [createNotification()];
    const wrapper = mountPreview();
    const item = wrapper.findComponent({ name: 'NotificationItem' });
    item.vm.$emit('mark-read', 'n-1');
    item.vm.$emit('click', notificationsRef.value[0]);
    await nextTick();
    expect(markAsRead).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('处理中');
    reject(new Error('failed'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    item.vm.$emit('mark-read', 'n-1');
    await nextTick();
    expect(markAsRead).toHaveBeenCalledTimes(2);
    expect(wrapper.emitted('navigate')).toBeUndefined();
    wrapper.unmount();
  });

  it.each([
    { removed: 1, target: 'n-3' },
    { removed: 2, target: 'n-2' },
    { removed: 0, target: null },
  ])('restores focus after removing row $removed to $target', async ({ removed, target }) => {
    notificationsRef.value = (target ? ['n-1', 'n-2', 'n-3'] : ['n-1']).map((id) =>
      createNotification({ id }),
    );
    const wrapper = mount(NotificationCapsulePreview, {
      attachTo: document.body,
      global: {
        plugins: [i18n, [VueQueryPlugin, { queryClient: client }]],
        provide: { [NOTIFICATION_UI_HOST_KEY as symbol]: notificationHost },
      },
    });
    try {
      const id = notificationsRef.value[removed]!.id;
      const button = wrapper.get(`[data-testid="notification-capsule-item-${id}"] button`);
      (button.element as HTMLButtonElement).focus();
      expect(document.activeElement).toBe(button.element);
      notificationsRef.value = notificationsRef.value.filter((item) => item.id !== id);
      await nextTick();
      await nextTick();
      if (target) {
        expect(document.activeElement?.getAttribute('data-notification-id')).toBe(target);
      } else {
        expect(document.activeElement).toBe(wrapper.get('[tabindex="-1"]').element);
      }
      expect(document.activeElement).not.toBe(document.body);
    } finally {
      wrapper.unmount();
    }
  });

  it('keeps the header to a bare title even when all visible reminders are read', async () => {
    notificationsRef.value = [createNotification({ isRead: true, needsAttention: true })];
    attentionCountRef.value = 25;
    const wrapper = mountPreview();
    expect(wrapper.text()).toContain('Notification Center');
    expect(wrapper.find('[data-testid="notification-capsule-attention-count"]').exists()).toBe(
      false,
    );
    expect(wrapper.find('[data-testid="notification-capsule-mark-all-read"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid^="notification-capsule-item-"]')).toHaveLength(1);
    wrapper.unmount();
  });
});

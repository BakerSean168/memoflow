/** @vitest-environment happy-dom */

import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { describe, expect, it } from 'vitest';
import type { NotificationClientDTO } from '@memoflow/notification-contracts';
import enNotification from '@notification-ui-test-host/locales/en-US/notification';
import { semanticToneSurfaceClass } from '@notification-ui-test-host/shared/constants/semantic-tone';
import InAppNotification from './InAppNotification.vue';
import NotificationItem from './NotificationItem.vue';
import { resolveNotificationSemanticTone } from '../presentation/notification-presentation';
import { createNotificationUiHost } from '@notification-ui-test-host/di/notification-ui-host';
import { NOTIFICATION_UI_HOST_KEY } from '../notification-ui-host';

const notificationHost = createNotificationUiHost();
notificationHost.components.ActionableWrapper = defineComponent({
  setup(_, { slots }) {
    return () => h('div', slots.default?.());
  },
});
notificationHost.menuLabel = (key: string) => key;

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: {
    'en-US': {
      common: { close: 'Close' },
      notification: enNotification,
    },
  },
});

function createNotification(overrides: Partial<NotificationClientDTO> = {}): NotificationClientDTO {
  return {
    id: 'notification-1',
    identityId: 'identity-1',
    title: 'Build finished',
    content: 'The build completed successfully.',
    type: 'SYSTEM',
    topic: null,
    workflowKey: null,
    category: 'System',
    importance: 'Moderate',
    isRead: false,
    readAt: null,
    status: 'Delivered',
    relatedEntityType: null,
    relatedEntityId: null,
    navigationIntent: null,
    actions: null,
    metadata: { outboxId: 'outbox-internal-1', retryCount: 3 },
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    deletedAt: null,
    notificationChannels: ['Email'],
    ...overrides,
  } as NotificationClientDTO;
}

function mountItem(overrides: Partial<NotificationClientDTO> = {}) {
  return mount(NotificationItem, {
    props: { notification: createNotification(overrides) },
    global: {
      plugins: [i18n],
      provide: { [NOTIFICATION_UI_HOST_KEY as symbol]: notificationHost },
    },
  });
}

describe('notification semantic controls', () => {
  it('renders a list notification action as a named button', () => {
    const wrapper = mountItem();
    const action = wrapper.get('[data-testid="notification-item"]');

    expect(action.element.tagName).toBe('BUTTON');
    expect(action.attributes('type')).toBe('button');
    expect(action.attributes('aria-label')).toBe('未读：Build finished');
  });

  it('uses the plain title for a read notification', () => {
    const wrapper = mountItem({ isRead: true });
    expect(wrapper.get('[data-testid="notification-item"]').attributes('aria-label')).toBe(
      'Build finished',
    );
    wrapper.unmount();
  });

  it('only shows mark-read for unread information; read history keeps its time', async () => {
    const unread = mountItem();
    expect(unread.get('[data-testid="notification-time"]').classes()).toContain(
      'notification-time--replaceable',
    );
    expect(
      unread.get('[data-testid="notification-header-actions"]').findAll('button'),
    ).toHaveLength(1);
    await unread.get('[data-testid="notification-mark-read"]').trigger('click');
    expect(unread.emitted('mark-read')).toEqual([['notification-1']]);
    const read = mountItem({ isRead: true });
    expect(read.find('[data-testid="notification-header-actions"]').exists()).toBe(false);
    expect(read.get('[data-testid="notification-time"]').classes()).not.toContain(
      'notification-time--replaceable',
    );
    const deferred = mountItem({ nextAttentionAt: Date.now() + 60_000, needsAttention: false });
    expect(deferred.find('[data-testid="notification-mark-read"]').exists()).toBe(false);
    unread.unmount();
    read.unmount();
    deferred.unmount();
  });

  it('maps notification categories and fallback types onto shared semantic tones', () => {
    expect(resolveNotificationSemanticTone('task', 'Info')).toBe('success');
    expect(resolveNotificationSemanticTone('goal', 'Info')).toBe('warning');
    expect(resolveNotificationSemanticTone('reminder', 'Info')).toBe('primary');
    expect(resolveNotificationSemanticTone('schedule', 'Info')).toBe('info');
    expect(resolveNotificationSemanticTone('general', 'Error')).toBe('destructive');
    expect(resolveNotificationSemanticTone('system', 'Error')).toBe('info');
    expect(resolveNotificationSemanticTone('account', 'Error')).toBe('primary');
    expect(resolveNotificationSemanticTone('general', 'Success')).toBe('success');
    expect(resolveNotificationSemanticTone('general', 'Warning')).toBe('warning');
    expect(resolveNotificationSemanticTone('general', 'Info')).toBe('info');
    expect(resolveNotificationSemanticTone('general', 'Reminder')).toBe('primary');
    expect(resolveNotificationSemanticTone('general', 'Unknown')).toBe('muted');

    expect(semanticToneSurfaceClass('primary')).toBe('bg-primary/10 text-primary');
    expect(semanticToneSurfaceClass('info')).toBe('bg-info/10 text-info');

    const reminder = mountItem({ category: 'Reminder', type: 'Info' });
    const schedule = mountItem({ category: 'Schedule', type: 'Info' });
    expect(reminder.html()).toContain('bg-primary/10 text-primary');
    expect(schedule.html()).toContain('bg-info/10 text-info');
    expect(reminder.html()).not.toContain('purple-');
    expect(schedule.html()).not.toContain('cyan-');
  });

  it('renders a known Task workflow without exposing contract or delivery internals', () => {
    const wrapper = mountItem({
      topic: 'task.reminder',
      workflowKey: 'task.reminder',
      category: 'Task',
      relatedEntityType: 'Task',
      relatedEntityId: 'task-42',
      navigationIntent: { route: '/tasks/task-42' },
    });

    expect(wrapper.text()).toContain('Task');
    for (const internalValue of [
      'task.reminder',
      'task-42',
      'Delivered',
      'Email',
      'outbox-internal-1',
      'retryCount',
    ]) {
      expect(wrapper.text()).not.toContain(internalValue);
    }
  });

  it('maps a dynamic Routine workflow to stable product wording', () => {
    const wrapper = mountItem({
      topic: 'routine:water-break:notification',
      workflowKey: 'routine:water-break',
      category: 'Reminder',
      relatedEntityType: 'Routine',
      relatedEntityId: 'routine-internal-88',
      navigationIntent: { route: '/notifications' },
    });

    expect(wrapper.text()).toContain('Routine');
    expect(wrapper.text()).not.toContain('Open related item');
    expect(wrapper.text()).not.toContain('routine:water-break');
    expect(wrapper.text()).not.toContain('routine-internal-88');
  });

  it('renders Routine owner commands as explicit quick actions without coupling them to read state', async () => {
    const wrapper = mountItem({
      title: 'Stand & Move',
      content: 'Take a short movement break.',
      workflowKey: 'routine.intervention',
      category: 'Reminder',
      type: 'REMINDER',
      relatedEntityType: 'Routine',
      relatedEntityId: 'routine-1',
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
            durationMs: 600000,
          },
        },
      ],
    });

    expect(wrapper.get('[data-testid="notification-action-complete"]').text()).toBe('Complete');
    expect(wrapper.get('[data-testid="notification-action-snooze-10m"]').text()).toBe('Snooze');

    await wrapper.get('[data-testid="notification-action-complete"]').trigger('click');
    expect(wrapper.emitted('execute-action')).toEqual([
      [{ notificationId: 'notification-1', actionKey: 'complete' }],
    ]);
    expect(wrapper.emitted('mark-read')).toBeUndefined();
  });

  it('falls back to localized category wording for an unknown workflow', () => {
    const wrapper = mountItem({
      topic: 'worker.outbox.email.retry',
      workflowKey: 'worker.outbox.email.retry',
      category: 'System',
      relatedEntityType: null,
      relatedEntityId: 'worker-job-9',
      navigationIntent: null,
    });

    expect(wrapper.text()).toContain('System');
    expect(wrapper.text()).not.toContain('worker.outbox.email.retry');
    expect(wrapper.text()).not.toContain('worker-job-9');
    expect(wrapper.text()).not.toContain('Open related item');
  });

  it.each([
    ['LOW', 'border-l-muted-foreground/45'],
    ['NORMAL', 'border-l-info/70'],
    ['HIGH', 'border-l-warning/70'],
    ['URGENT', 'border-l-destructive/70'],
    ['UNKNOWN', 'border-l-info/70'],
  ])(
    'maps toast priority %s without changing click or close behavior',
    async (priority, border) => {
      const notification = {
        id: 'toast-1',
        title: 'Reminder',
        message: 'Due',
        type: 'REMINDER',
        priority,
      };
      const wrapper = mount(InAppNotification, {
        props: { notifications: [notification] },
        global: { plugins: [i18n], stubs: { Teleport: true, TransitionGroup: false } },
      });
      const toast = wrapper.get('button').element.parentElement!;
      expect(toast.classList.contains(border)).toBe(true);
      expect(toast.classList.contains('animate-pulse-shadow')).toBe(priority === 'URGENT');

      const buttons = wrapper.findAll('button');
      await buttons[0].trigger('click');
      await buttons[1].trigger('click');
      expect(wrapper.emitted('notification-click')).toEqual([[notification]]);
      expect(wrapper.emitted('close')).toEqual([['toast-1']]);
      wrapper.unmount();
    },
  );

  it('keeps toast content and close as separate named buttons', () => {
    const wrapper = mount(InAppNotification, {
      props: {
        notifications: [
          {
            id: 'toast-1',
            title: 'Reminder due',
            message: 'Stand up and stretch.',
            type: 'REMINDER',
            priority: 'NORMAL',
          },
        ],
      },
      global: {
        plugins: [i18n],
        stubs: { Teleport: true, TransitionGroup: false },
      },
    });
    const buttons = wrapper.findAll('button');

    expect(buttons).toHaveLength(2);
    expect(buttons[0].attributes('aria-label')).toBe('Reminder due');
    expect(buttons[1].attributes('aria-label')).toBe('Close');
    expect(wrapper.html()).toContain('border-l-info/70');
    expect(wrapper.html()).not.toMatch(/border-l-(blue|orange|red|gray)-\d+/);
  });
});

describe('Routine notification icon actions', () => {
  function routineItem() {
    return mount(NotificationItem, {
      props: {
        notification: createNotification({
          actions: [
            {
              kind: 'owner-command',
              actionKey: 'complete',
              labelKey: 'routine.action.complete',
              owner: { type: 'routine-occurrence', id: 'occ-1' },
              commandKey: 'routine.complete',
            },
            {
              kind: 'owner-command',
              actionKey: 'snooze-10m',
              labelKey: 'routine.action.snooze10m',
              owner: { type: 'routine-occurrence', id: 'occ-1' },
              commandKey: 'routine.snooze',
            },
          ],
        }),
      },
      global: {
        plugins: [i18n],
        stubs: {
          Dialog: { props: ['open'], template: '<div v-if="open"><slot /></div>' },
          DialogContent: { template: '<div><slot /></div>' },
          DialogHeader: { template: '<div><slot /></div>' },
          DialogTitle: { template: '<h2><slot /></h2>' },
          DropdownMenu: { template: '<div><slot /></div>' },
          DropdownMenuTrigger: { template: '<div><slot /></div>' },
          DropdownMenuContent: { template: '<div><slot /></div>' },
          DropdownMenuItem: {
            emits: ['select'],
            template: '<button @click="$emit(\'select\')"><slot /></button>',
          },
        },
      },
    });
  }

  it('replaces header time with two named actions and only executes on selection or complete', async () => {
    const wrapper = routineItem();
    const complete = wrapper.get('[data-testid="notification-action-complete"]');
    const snooze = wrapper.get('[data-testid="notification-action-snooze-10m"]');
    expect(complete.find('svg').exists()).toBe(true);
    expect(complete.attributes('aria-label')).toBe('Complete');
    expect(complete.attributes('title')).toBe('Complete');
    expect(snooze.find('svg').exists()).toBe(true);
    expect(wrapper.find('[data-testid="notification-snooze-badge"]').exists()).toBe(false);
    expect(snooze.attributes('aria-label')).toBe('Snooze');
    expect(wrapper.find('[data-testid="notification-mark-read"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="notification-time"]').classes()).toContain(
      'notification-time--replaceable',
    );
    expect(wrapper.get('[data-testid="notification-header-actions"]').classes()).toContain(
      'row-start-1',
    );
    expect(complete.element.closest('[data-testid="notification-item"]')).toBeNull();
    expect(wrapper.get('[data-testid="notification-quick-actions"]').classes()).toContain(
      'shrink-0',
    );
    await snooze.trigger('click');
    expect(wrapper.emitted('execute-action')).toBeUndefined();
    await complete.trigger('click');
    expect(wrapper.emitted('execute-action')).toEqual([
      [{ notificationId: 'notification-1', actionKey: 'complete' }],
    ]);
    wrapper.unmount();
  });

  it.each([5, 10, 30, 60])('selects the %s minute menu option', async (minutes) => {
    const wrapper = routineItem();
    await wrapper.get(`[data-testid="notification-snooze-${minutes}"]`).trigger('click');
    expect(wrapper.emitted('execute-action')).toEqual([
      [
        {
          notificationId: 'notification-1',
          actionKey: 'snooze-10m',
          snoozeDurationMs: minutes * 60_000,
        },
      ],
    ]);
    wrapper.unmount();
  });

  it('accepts a custom duration through a labelled numeric input', async () => {
    const wrapper = routineItem();
    await wrapper.get('[data-testid="notification-snooze-custom"]').trigger('click');
    await wrapper.get('input[type="number"]').setValue(25);
    await wrapper.get('[data-testid="notification-snooze-apply"]').trigger('click');
    expect(wrapper.emitted('execute-action')).toEqual([
      [
        {
          notificationId: 'notification-1',
          actionKey: 'snooze-10m',
          snoozeDurationMs: 1_500_000,
        },
      ],
    ]);
    wrapper.unmount();
  });
});

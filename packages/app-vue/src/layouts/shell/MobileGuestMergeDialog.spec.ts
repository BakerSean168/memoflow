import { defineComponent, h } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { describe, expect, it, vi } from 'vitest';
import {
  MOBILE_GUEST_MERGE_PORT_KEY,
  createIdleMobileGuestMergeSnapshot,
  type MobileGuestMergePort,
  type MobileGuestMergeSnapshot,
} from '../../di/mobile-guest-merge';
import shell from '../../locales/zh-CN/shell';
import MobileGuestMergeDialog from './MobileGuestMergeDialog.vue';

const PassThrough = defineComponent({
  props: {
    open: Boolean,
    closeDisabled: Boolean,
    testId: String,
  },
  emits: ['request-close', 'update:open'],
  setup(props, { slots }) {
    return () =>
      props.open
        ? h('div', { 'data-testid': props.testId ?? 'dialog-stub' }, [
            slots.title?.(),
            slots.description?.(),
            slots.default?.(),
            slots.footer?.(),
          ])
        : null;
  },
});

function mountDialog(overrides: Partial<MobileGuestMergeSnapshot>) {
  const snapshot: MobileGuestMergeSnapshot = {
    ...createIdleMobileGuestMergeSnapshot(),
    visible: true,
    targetAccountLabel: 'Alice',
    ...overrides,
  };
  const listeners = new Set<(next: MobileGuestMergeSnapshot) => void>();
  const port: MobileGuestMergePort = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open: vi.fn(async () => undefined),
    merge: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
    decline: vi.fn(),
    defer: vi.fn(),
    dismiss: vi.fn(),
  };
  const wrapper = mount(MobileGuestMergeDialog, {
    global: {
      plugins: [createI18n({ legacy: false, locale: 'zh-CN', messages: { 'zh-CN': { shell } } })],
      provide: { [MOBILE_GUEST_MERGE_PORT_KEY as symbol]: port },
      stubs: { Dialog: PassThrough, ProductDialogShell: PassThrough },
    },
  });
  return { wrapper, port };
}

describe('MobileGuestMergeDialog', () => {
  it('renders prompt copy, counts, and routes the three actions + close=defer', async () => {
    const { wrapper, port } = mountDialog({
      phase: 'prompt',
      summary: {
        totalCount: 5,
        categories: { goals: 2, tasks: 3 },
        pendingItems: [],
        pendingCount: 0,
        hasImportableData: true,
      },
    });

    expect(wrapper.text()).toContain('要合并本机数据吗？');
    expect(wrapper.text()).toContain('Alice');
    expect(wrapper.text()).toContain('可合并 5 条数据');
    expect(wrapper.get('[data-testid="mobile-guest-merge-categories"]').text()).toContain('目标');
    expect(wrapper.get('[data-testid="mobile-guest-merge-categories"]').text()).toContain('任务');

    await wrapper.get('[data-testid="mobile-guest-merge-confirm"]').trigger('click');
    expect(port.merge).toHaveBeenCalledTimes(1);

    await wrapper.get('[data-testid="mobile-guest-merge-decline"]').trigger('click');
    expect(port.decline).toHaveBeenCalledTimes(1);

    await wrapper.get('[data-testid="mobile-guest-merge-defer"]').trigger('click');
    expect(port.defer).toHaveBeenCalledTimes(1);

    wrapper.findComponent(PassThrough).vm.$emit('request-close');
    await flushPromises();
    expect(port.defer).toHaveBeenCalledTimes(2);
  });

  it('disables closing while running and reports waiting_sync vs synced vs partial', async () => {
    const running = mountDialog({
      phase: 'running',
      progress: { current: 2, total: 5 },
    });
    expect(running.wrapper.get('[data-testid="mobile-guest-merge-running"]').text()).toContain(
      '正在合并到当前账号',
    );
    running.wrapper.findComponent(PassThrough).vm.$emit('request-close');
    expect(running.port.defer).not.toHaveBeenCalled();
    expect(running.port.dismiss).not.toHaveBeenCalled();

    const waiting = mountDialog({
      phase: 'waiting_sync',
      copiedCount: 3,
      skippedCount: 1,
      pendingUploadCount: 3,
    });
    expect(waiting.wrapper.get('[data-testid="mobile-guest-merge-status"]').text()).toContain(
      '本机已合并，等待同步',
    );

    const synced = mountDialog({
      phase: 'synced',
      copiedCount: 3,
      skippedCount: 0,
      pendingUploadCount: 0,
    });
    expect(synced.wrapper.get('[data-testid="mobile-guest-merge-status"]').text()).toContain(
      '已合并并同步完成',
    );

    const partial = mountDialog({
      phase: 'partial',
      copiedCount: 2,
      skippedCount: 0,
      pendingCount: 1,
      pendingItems: [
        {
          table: 'user_preference_records',
          category: 'preferences',
          count: 1,
          reason: 'unsupported_safe_append',
        },
      ],
    });
    expect(partial.wrapper.get('[data-testid="mobile-guest-merge-status"]').text()).toContain(
      '暂不支持自动合并',
    );
    expect(partial.wrapper.get('[data-testid="mobile-guest-merge-pending"]').text()).toContain(
      '偏好设置',
    );
  });

  it('shows explicit alerts for unreadable, failed (retryable) and account_switched', async () => {
    const unreadable = mountDialog({ phase: 'unreadable' });
    expect(unreadable.wrapper.get('[data-testid="mobile-guest-merge-error"]').text()).toContain(
      '无法读取',
    );

    const failed = mountDialog({ phase: 'failed' });
    expect(failed.wrapper.get('[data-testid="mobile-guest-merge-error"]').text()).toContain(
      '合并未完成',
    );
    await failed.wrapper.get('[data-testid="mobile-guest-merge-retry"]').trigger('click');
    expect(failed.port.retry).toHaveBeenCalledTimes(1);

    const switched = mountDialog({ phase: 'account_switched' });
    expect(switched.wrapper.get('[data-testid="mobile-guest-merge-error"]').text()).toContain(
      '账号已切换',
    );
  });
});

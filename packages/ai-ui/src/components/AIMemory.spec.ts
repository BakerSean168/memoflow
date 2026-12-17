import { installAiUiHost } from '@ai-ui-test-host/di/ai-ui-host';
installAiUiHost();
/** @vitest-environment jsdom */
import { computed, ref, shallowRef } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { describe, expect, it, vi } from 'vitest';
import { productionLocaleMessages } from '@ai-ui-test-host/locales/production-messages';
import AIMemoryPicker from './AIMemoryPicker.vue';
import AIMemoryReceipt from './AIMemoryReceipt.vue';
import AIMemorySave from './AIMemorySave.vue';
import {
  ChatMemoryKey,
  useMemorySelection,
  type ChatMemoryContext,
} from '../composables/useChatMemory';

vi.mock('@memoflow/ui-vue-shadcn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/ui-vue-shadcn')>();
  const { defineComponent, h } = await import('vue');
  const passthrough = (name: string) =>
    defineComponent({
      name,
      inheritAttrs: false,
      setup(_props, { slots, attrs }) {
        return () => h('div', attrs, slots.default?.());
      },
    });
  return {
    ...actual,
    Popover: passthrough('Popover'),
    PopoverTrigger: passthrough('PopoverTrigger'),
    PopoverContent: passthrough('PopoverContent'),
    Dialog: passthrough('Dialog'),
    DialogContent: passthrough('DialogContent'),
    DialogHeader: passthrough('DialogHeader'),
    DialogFooter: passthrough('DialogFooter'),
    DialogTitle: passthrough('DialogTitle'),
    DialogDescription: passthrough('DialogDescription'),
  };
});

const binding = {
  bindingId: '11111111-1111-4111-8111-111111111111',
  bindingVersion: 1,
  agentInstanceId: 'agent-1',
  sourceId: 'svc.memory',
  displayName: '团队记忆',
  access: 'read_write' as const,
  defaultWrite: true,
  state: 'active' as const,
};
const source = {
  sourceId: 'svc.memory',
  contractVersion: 1 as const,
  displayName: '记忆服务',
  kind: 'external' as const,
  capabilities: { search: true as const, remember: true as const },
};
const previewValue = {
  agentInstanceId: 'agent-1',
  conversationId: 'conv-1',
  bindingId: binding.bindingId,
  bindingVersion: 1,
  sourceId: 'svc.memory',
  issuedAt: Date.now(),
  expiresAt: Date.now() + 60_000,
  items: [
    {
      ref: 'mem_22222222-2222-4222-8222-222222222222',
      text: '发布前先跑定向测试',
      tokenCount: 8,
      truncated: true,
    },
  ],
};
const draft = {
  agentInstanceId: 'agent-1',
  conversationId: 'conv-1',
  bindingId: binding.bindingId,
  bindingVersion: 1,
  draftId: '33333333-3333-4333-8333-333333333333',
  issuedAt: Date.now(),
  expiresAt: Date.now() + 60_000,
  sourceId: 'svc.memory',
  displayName: '团队记忆',
  text: '记住这件事',
  scope: 'profile' as const,
  accessibleAgentInstanceIds: ['agent-1'],
};

function fakeMemory() {
  const selection = useMemorySelection();
  const preview = vi.fn(async () => ({ status: 'ok' as const, value: previewValue }));
  const prepare = vi.fn(async ({ text }: { text: string }) => ({
    status: 'ok' as const,
    value: { ...draft, text },
  }));
  const confirm = vi.fn(async () => ({
    status: 'saved' as const,
    sourceId: 'svc.memory',
    bindingId: binding.bindingId,
    bindingVersion: 1,
  }));
  const cancel = vi.fn(async () => ({ status: 'ok' as const, value: null }));
  const memory = {
    agent: computed(() => 'agent-1'),
    agentName: computed(() => 'Codex 助手'),
    catalog: shallowRef({
      status: 'ok' as const,
      value: { sources: [source], bindings: [binding] },
    }),
    catalogLoading: ref(false),
    bindings: computed(() => [binding]),
    writable: computed(() => [binding]),
    defaultWritable: computed(() => binding),
    source: () => source,
    selection,
    epoch: shallowRef(0),
    conversation: ref('conv-1'),
    busy: ref(false),
    refresh: vi.fn(async () => undefined),
    preview,
    prepare,
    confirm,
    cancel,
  } as unknown as ChatMemoryContext;
  return { memory, preview, prepare, confirm, cancel, selection };
}

function i18n() {
  return createI18n({
    legacy: false,
    locale: 'zh-CN',
    messages: productionLocaleMessages as never,
  });
}
function buttonByText(wrapper: ReturnType<typeof mount>, text: string) {
  const button = wrapper.findAll('button').find((entry) => entry.text().includes(text));
  if (!button) throw new Error(`button not found: ${text}; saw: ${wrapper.text()}`);
  return button;
}
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function openPicker(memory: ChatMemoryContext) {
  const wrapper = mount(AIMemoryPicker, {
    props: { memory },
    global: { plugins: [i18n()] },
  });
  wrapper.getComponent({ name: 'Popover' }).vm.$emit('update:open', true);
  await wrapper.get('input').setValue('发布流程');
  return wrapper;
}

describe('AIMemoryPicker consent and preview', () => {
  it('refusing consent issues no query, confirming previews and toggles items', async () => {
    const { memory, preview, selection } = fakeMemory();
    const wrapper = await openPicker(memory);
    await buttonByText(wrapper, '查询').trigger('click');
    expect(wrapper.find('[data-testid="memory-consent"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('发布流程');
    expect(wrapper.text()).toContain('团队记忆');
    await buttonByText(wrapper, '拒绝').trigger('click');
    expect(preview).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('未向任何来源发送查询');

    await buttonByText(wrapper, '查询').trigger('click');
    await buttonByText(wrapper, '确认发送并预览').trigger('click');
    await flushPromises();
    expect(preview).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('发布前先跑定向测试');
    expect(wrapper.text()).toContain('已截断');
    await buttonByText(wrapper, '发布前先跑定向测试').trigger('click');
    expect(selection.items.value).toHaveLength(1);
    await buttonByText(wrapper, '发布前先跑定向测试').trigger('click');
    expect(selection.items.value).toHaveLength(0);
  });

  it('closing the popover drops the preview so it does not reappear', async () => {
    const { memory } = fakeMemory();
    const wrapper = await openPicker(memory);
    await buttonByText(wrapper, '查询').trigger('click');
    await buttonByText(wrapper, '确认发送并预览').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="memory-preview"]').exists()).toBe(true);

    const popover = wrapper.findComponent({ name: 'Popover' });
    popover.vm.$emit('update:open', false);
    await flushPromises();
    expect(wrapper.find('[data-testid="memory-preview"]').exists()).toBe(false);

    popover.vm.$emit('update:open', true);
    await flushPromises();
    expect(wrapper.find('[data-testid="memory-preview"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('发布前先跑定向测试');
  });

  it('does not apply a preview that resolves after the popover closed', async () => {
    const { memory, preview } = fakeMemory();
    const pendingPreview = deferred<{ status: 'ok'; value: typeof previewValue }>();
    preview.mockReturnValueOnce(pendingPreview.promise);
    const wrapper = await openPicker(memory);
    await buttonByText(wrapper, '查询').trigger('click');
    await buttonByText(wrapper, '确认发送并预览').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="memory-preview"]').exists()).toBe(false);

    wrapper.findComponent({ name: 'Popover' }).vm.$emit('update:open', false);
    await flushPromises();

    pendingPreview.resolve({ status: 'ok', value: previewValue });
    await flushPromises();
    expect(wrapper.find('[data-testid="memory-preview"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('发布前先跑定向测试');
  });
});

describe('AIMemorySave confirmation', () => {
  it('requires reprepare after editing, then confirms once and shows the receipt', async () => {
    const { memory, prepare, confirm } = fakeMemory();
    const wrapper = mount(AIMemorySave, {
      props: { content: '记住这件事' },
      global: { plugins: [i18n()], provide: { [ChatMemoryKey as symbol]: memory } },
    });
    await wrapper.find('[data-testid="memory-save-trigger"]').trigger('click');
    await buttonByText(wrapper, '准备确认').trigger('click');
    await flushPromises();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('可访问的 Agent：agent-1');
    await wrapper.find('textarea').setValue('改过的正文');
    expect(
      wrapper.find('[data-testid="memory-save-confirm"]').attributes('disabled'),
    ).toBeDefined();
    await buttonByText(wrapper, '重新准备确认').trigger('click');
    await flushPromises();
    const confirmButton = wrapper.find('[data-testid="memory-save-confirm"]');
    await confirmButton.trigger('click');
    await confirmButton.trigger('click');
    await flushPromises();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain('已保存到「团队记忆」（svc.memory）');
  });

  it('does not allow another confirmation when the write result is unknown', async () => {
    const { memory } = fakeMemory();
    memory.confirm = vi.fn(async () => ({ status: 'unknown' as const }));
    const wrapper = mount(AIMemorySave, {
      props: { content: '记住这件事' },
      global: { plugins: [i18n()], provide: { [ChatMemoryKey as symbol]: memory } },
    });
    await wrapper.get('[data-testid="memory-save-trigger"]').trigger('click');
    await buttonByText(wrapper, '准备确认').trigger('click');
    await flushPromises();
    await wrapper.get('[data-testid="memory-save-confirm"]').trigger('click');
    await flushPromises();
    expect(memory.confirm).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="memory-save-confirm"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('团队记忆');
  });

  it('invalidates a pending draft when the conversation changes', async () => {
    const { memory, cancel } = fakeMemory();
    const wrapper = mount(AIMemorySave, {
      props: { content: '记住这件事' },
      global: { plugins: [i18n()], provide: { [ChatMemoryKey as symbol]: memory } },
    });
    await wrapper.get('[data-testid="memory-save-trigger"]').trigger('click');
    await buttonByText(wrapper, '准备确认').trigger('click');
    await flushPromises();
    memory.epoch.value++;
    await flushPromises();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="memory-draft"]').exists()).toBe(false);
  });

  it('cancelling a prepared draft writes nothing', async () => {
    const { memory, confirm, cancel } = fakeMemory();
    const wrapper = mount(AIMemorySave, {
      props: { content: '记住这件事' },
      global: { plugins: [i18n()], provide: { [ChatMemoryKey as symbol]: memory } },
    });
    await wrapper.find('[data-testid="memory-save-trigger"]').trigger('click');
    await buttonByText(wrapper, '准备确认').trigger('click');
    await flushPromises();
    await buttonByText(wrapper, '取消').trigger('click');
    await flushPromises();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('drops a prepared draft that resolves after an Agent switch', async () => {
    const { memory, prepare, cancel } = fakeMemory();
    const pendingPrepare = deferred<{ status: 'ok'; value: typeof draft }>();
    prepare.mockReturnValueOnce(pendingPrepare.promise);
    const wrapper = mount(AIMemorySave, {
      props: { content: '记住这件事' },
      global: { plugins: [i18n()], provide: { [ChatMemoryKey as symbol]: memory } },
    });
    await wrapper.find('[data-testid="memory-save-trigger"]').trigger('click');
    await buttonByText(wrapper, '准备确认').trigger('click');
    await flushPromises();

    memory.epoch.value++;
    await flushPromises();

    pendingPrepare.resolve({ status: 'ok', value: { ...draft, text: '记住这件事' } });
    await flushPromises();
    expect(wrapper.find('[data-testid="memory-draft"]').exists()).toBe(false);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe('AIMemoryReceipt counts', () => {
  it('counts assembled items apart from sent ones instead of calling them sent', () => {
    const wrapper = mount(AIMemoryReceipt, {
      props: {
        receipt: {
          status: 'assembled',
          items: [
            { status: 'assembled', sourceId: 'svc.memory', truncated: false },
            { status: 'assembled', sourceId: 'svc.memory', truncated: true },
            { status: 'omitted', sourceId: 'svc.memory', reason: 'budget' },
          ],
        },
      },
      global: { plugins: [i18n()] },
    });
    const text = wrapper.text();
    expect(text).toContain('记忆回执');
    expect(text).toContain('已组装 2 项，已发送 0 项，未纳入 1 项');
    expect(text).toContain('已组装');
    expect(text).toContain('未纳入');
    expect(text).toContain('超出本轮上下文预算');
    expect(text).not.toContain('已发送 2 项');
  });

  it('never promises that cancelled or failed items were withdrawn', () => {
    const wrapper = mount(AIMemoryReceipt, {
      props: {
        receipt: {
          status: 'not_delivered',
          items: [
            { status: 'omitted', sourceId: 'svc.memory', reason: 'cancelled' },
            { status: 'omitted', sourceId: 'svc.memory', reason: 'send_failed' },
          ],
        },
      },
      global: { plugins: [i18n()] },
    });
    const text = wrapper.text();
    expect(text).toContain('未发送');
    expect(text).toContain('已取消');
    expect(text).toContain('发送失败');
    expect(text).not.toMatch(/撤回|撤销/);
  });
});

describe('memory selection invalidation', () => {
  it('drops references after a switch reset instead of submitting them', () => {
    const selection = useMemorySelection();
    selection.toggle(previewValue as never, '团队记忆', previewValue.items[0] as never);
    const consume = selection.consume();
    selection.reset();
    expect(consume('conv-1')).toEqual([]);
  });
});

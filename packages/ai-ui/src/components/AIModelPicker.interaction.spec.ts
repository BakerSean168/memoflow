import { installAiUiHost } from '@ai-ui-test-host/di/ai-ui-host';
installAiUiHost();
/** @vitest-environment jsdom */
import { nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { productionLocaleMessages } from '@ai-ui-test-host/locales/production-messages';
import AIComposerControls from './AIComposerControls.vue';

/**
 * Fixed model-picker interaction spec (issue #1325 slice 3), with T3 Code as the
 * oracle (`apps/web/src/components/chat/ProviderModelPicker.tsx`,
 * `ModelPickerContent.tsx`, `ComposerModelEffort.tsx`).
 *
 * The accepted spec is written down here so a later refactor cannot silently
 * regress it:
 *  1. The Agent rail is the left column and choosing an Agent drives *both*
 *     right-hand columns. The Reasoning column never waits for a model click.
 *  2. Reasoning levels belong to the model shown in the column and stay
 *     adjustable; choosing a level for a previewed model commits that model.
 *  3. The picker's bottom row holds the service-tier (Fast/Standard) segment and
 *     the permission control; the footer is present even before a model commit.
 *  4. Theme colours and business semantics stay MemoFlow's own — this suite
 *     asserts behaviour and structure, not T3's palette.
 */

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
  };
});

const agents = [
  { id: 'local:codex', name: 'Codex', driver: 'codex' as const, enabled: true, configured: true },
  {
    id: 'local:claude',
    name: 'Claude Code',
    driver: 'claude' as const,
    enabled: true,
    configured: true,
  },
];
const codexModel = {
  key: 'gpt-5',
  agentKey: 'local:codex',
  agentInstanceId: 'codex',
  providerId: 'connection-codex',
  providerName: 'Codex',
  modelId: 'gpt-5',
  modelName: 'GPT-5',
  reasoningEfforts: ['low', 'medium', 'high'],
  defaultReasoningEffort: 'medium',
  serviceTiers: [{ id: 'priority', name: 'Fast' }],
};
const claudeModel = {
  key: 'sonnet',
  agentKey: 'local:claude',
  agentInstanceId: 'claude',
  providerId: 'connection-claude',
  providerName: 'Claude Code',
  modelId: 'sonnet',
  modelName: 'Sonnet',
  reasoningEfforts: ['minimal', 'high'],
  defaultReasoningEffort: 'high',
};

function setup() {
  return mount(AIComposerControls, {
    props: {
      agents,
      selectedAgentId: 'local:codex',
      models: [codexModel, claudeModel],
      selectedModelKey: codexModel.key,
      nativeModelOptions: {},
      native: true,
      permissionMode: 'approval-required',
      disabled: false,
    },
    global: {
      plugins: [
        createI18n({
          legacy: false,
          locale: 'zh-CN',
          messages: productionLocaleMessages,
        }),
      ],
    },
  });
}

async function openPicker(wrapper: ReturnType<typeof setup>) {
  (wrapper.vm as unknown as { setMenu: (menu: 'models', open: boolean) => void }).setMenu(
    'models',
    true,
  );
  await nextTick();
}

describe('model picker fixed interaction spec', () => {
  beforeEach(() => localStorage.clear());

  it('moves the highlighted result without losing search focus or directly handing off history', async () => {
    const wrapper = setup();
    document.body.appendChild(wrapper.element);
    try {
      await wrapper.setProps({
        hasConversationHistory: true,
        models: [
          { ...codexModel, modelName: 'Shared model' },
          { ...claudeModel, modelName: 'Shared model' },
        ],
      });
      await openPicker(wrapper);
      const search = wrapper.get('[data-testid="ai-model-picker-search"]');
      await search.setValue('shared');
      const rows = wrapper.findAll('[data-testid="ai-model-picker-option"]');
      const activeRow = () =>
        document.getElementById(search.attributes('aria-activedescendant') ?? '');
      expect(activeRow()?.contains(rows[0]!.element)).toBe(true);
      const scrollIntoView = vi.fn();
      Object.defineProperty(rows[1]!.element, 'scrollIntoView', { value: scrollIntoView });
      await search.trigger('keydown', { key: 'ArrowDown' });
      expect(document.activeElement).toBe(search.element);
      expect(activeRow()?.contains(rows[1]!.element)).toBe(true);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
      await search.trigger('keydown', { key: 'ArrowUp', isComposing: true });
      await search.trigger('keydown', { key: 'Enter' });
      expect(wrapper.emitted('selectModel')).toEqual([['sonnet', 'local:claude']]);
      expect(wrapper.emitted('switchWithHistory')).toBeUndefined();
      await search.setValue('shared gpt');
      expect(activeRow()?.contains(rows[0]!.element)).toBe(true);
      await search.setValue('absent');
      expect(search.attributes('aria-activedescendant')).toBeUndefined();
    } finally {
      wrapper.element.remove();
      wrapper.unmount();
    }
  });

  // ProviderModelPicker.composition.browser.test.tsx (T3 e783df705), Vue event target.
  it('keeps composition keys out of model selection and dismissal', async () => {
    const wrapper = setup();
    await openPicker(wrapper);
    const search = wrapper.get('[data-testid="ai-model-picker-search"]');
    await search.setValue('Sonnet');
    const escaped = vi.fn();
    wrapper.element.addEventListener('keydown', escaped);
    for (const nativeEvent of [{ isComposing: true }, { keyCode: 229 }]) {
      for (const key of ['Enter', 'Escape']) {
        const event = new KeyboardEvent('keydown', {
          key,
          ...nativeEvent,
          bubbles: true,
          cancelable: true,
        });
        search.element.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
        expect(escaped).not.toHaveBeenCalled();
        expect(wrapper.emitted('selectModel')).toBeUndefined();
      }
    }
    await search.trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('selectModel')).toEqual([['sonnet', 'local:claude']]);
    wrapper.unmount();
  });

  it('moves from search to the provider rail and the selected effort without changing models', async () => {
    const wrapper = setup();
    document.body.appendChild(wrapper.element);
    try {
      await openPicker(wrapper);
      const search = wrapper.get('[data-testid="ai-model-picker-search"]');
      const codex = wrapper.get('[data-testid="ai-model-picker-agent-local:codex"]');
      const claude = wrapper.get('[data-testid="ai-model-picker-agent-local:claude"]');
      await search.trigger('keydown', { key: 'ArrowLeft' });
      expect(document.activeElement).toBe(codex.element);
      await codex.trigger('keydown', { key: 'ArrowDown' });
      expect(document.activeElement).toBe(claude.element);
      await claude.trigger('keydown', { key: 'ArrowRight' });
      expect(document.activeElement).toBe(search.element);
      await search.trigger('keydown', { key: 'Tab', shiftKey: true });
      expect(document.activeElement).toBe(codex.element);
      await codex.trigger('click');
      expect(document.activeElement).toBe(search.element);
      const medium = wrapper.get('[data-testid="ai-traits-effort-medium"]');
      const scrollIntoView = vi.fn();
      Object.defineProperty(medium.element, 'scrollIntoView', { value: scrollIntoView });
      await search.trigger('keydown', { key: 'ArrowRight' });
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
      expect(document.activeElement).toBe(medium.element);
      await medium.trigger('keydown', { key: 'ArrowLeft' });
      expect(document.activeElement).toBe(search.element);
      expect(wrapper.emitted('selectModel')).toBeUndefined();
    } finally {
      wrapper.element.remove();
      wrapper.unmount();
    }
  });

  it('respects the search caret and never commits a blocked hit or a composition shortcut', async () => {
    const wrapper = setup();
    await openPicker(wrapper);
    const search = wrapper.get('[data-testid="ai-model-picker-search"]');
    await search.setValue('Sonnet');
    const input = search.element as HTMLInputElement;
    input.setSelectionRange(1, 1);
    await search.trigger('keydown', { key: 'ArrowRight' });
    input.setSelectionRange(6, 6);
    await search.trigger('keydown', { key: '1', ctrlKey: true, keyCode: 229 });
    expect(wrapper.emitted('selectModel')).toBeUndefined();
    await wrapper.setProps({
      agents: [agents[0]!, { ...agents[1]!, switchBlockedReason: 'busy' }],
    });
    await search.trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('selectModel')).toBeUndefined();
    await wrapper.setProps({ agents });
    await search.trigger('keydown', { key: 'ArrowRight' });
    expect(wrapper.emitted('selectModel')).toEqual([['sonnet', 'local:claude']]);
    wrapper.unmount();
  });

  it('lays out the Agent rail, the model list and the Reasoning column together', async () => {
    const wrapper = setup();
    await openPicker(wrapper);
    const body = wrapper.get('[data-testid="ai-model-picker-body"]');
    expect(body.find('[data-testid="ai-model-picker-sidebar"]').exists()).toBe(true);
    expect(body.find('[data-testid="ai-model-picker-results"]').exists()).toBe(true);
    // Rule 1: the Reasoning column is part of the body from the first open.
    expect(body.find('[data-testid="ai-model-picker-options"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('lets the Agent rail drive the model list and the Reasoning column at once', async () => {
    const wrapper = setup();
    await openPicker(wrapper);
    expect(wrapper.get('[data-testid="ai-traits-model"]').text()).toBe('GPT-5');

    await wrapper.get('[data-testid="ai-model-picker-agent-local:claude"]').trigger('click');
    await nextTick();

    // Rule 1: one click on the Agent changes both right-hand columns.
    const rows = wrapper.findAll('[data-testid="ai-model-picker-option"]');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.text()).toContain('Sonnet');
    expect(wrapper.get('[data-testid="ai-traits-model"]').text()).toBe('Sonnet');
    expect(wrapper.findAll('[data-testid^="ai-traits-effort-"]')).toHaveLength(2);
    wrapper.unmount();
  });

  it('keeps Reasoning levels adjustable and commits a previewed model with the chosen level', async () => {
    const wrapper = setup();
    await openPicker(wrapper);
    await wrapper.get('[data-testid="ai-model-picker-agent-local:claude"]').trigger('click');
    await nextTick();
    // Rule 2: no dead "select the model first" state.
    expect(wrapper.find('[data-testid="ai-traits-locked"]').exists()).toBe(false);
    const high = wrapper.get('[data-testid="ai-traits-effort-high"]');
    expect(high.attributes('disabled')).toBeUndefined();
    await high.trigger('click');
    expect(wrapper.emitted('selectModel')).toEqual([
      ['sonnet', 'local:claude', { kind: 'reasoningEffort', value: 'high' }],
    ]);
    wrapper.unmount();
  });

  it('keeps the service tier and permission control on the bottom row', async () => {
    const wrapper = setup();
    await openPicker(wrapper);
    const footer = wrapper.get('[data-testid="ai-model-picker-footer"]');
    // Rule 3: the footer exists with both controls, ordered tier then permission.
    expect(footer.find('[data-testid="ai-model-picker-speed"]').exists()).toBe(true);
    expect(footer.find('[data-testid="ai-model-picker-permissions"]').exists()).toBe(true);
    const ids = footer
      .findAll('[data-testid]')
      .map((node) => node.attributes('data-testid'))
      .filter((id): id is string => Boolean(id));
    expect(ids.indexOf('ai-model-picker-speed')).toBeLessThan(
      ids.indexOf('ai-model-picker-permissions'),
    );
    // The "Fast" label comes from the Agent's own advertised tier name.
    expect(footer.get('[data-testid="ai-model-picker-speed-priority"]').text()).toBe('Fast');
    wrapper.unmount();
  });

  it('applies a tier chosen on the previewed model in the same commit', async () => {
    const wrapper = setup();
    await openPicker(wrapper);
    await wrapper.get('[data-testid="ai-model-picker-agent-local:claude"]').trigger('click');
    await nextTick();
    // Claude advertises no tiers, so the segment is absent rather than empty.
    expect(wrapper.find('[data-testid="ai-model-picker-speed"]').exists()).toBe(false);

    await wrapper.get('[data-testid="ai-model-picker-agent-local:codex"]').trigger('click');
    await nextTick();
    await wrapper.get('[data-testid="ai-model-picker-speed-priority"]').trigger('click');
    expect(wrapper.emitted('modelOption')).toEqual([['serviceTier', 'priority']]);
    wrapper.unmount();
  });
});

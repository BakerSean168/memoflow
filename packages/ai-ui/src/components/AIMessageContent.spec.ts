import { installAiUiHost } from '@ai-ui-test-host/di/ai-ui-host';
installAiUiHost();
import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createI18n } from 'vue-i18n';
import AIMessageContent from './AIMessageContent.vue';
import { createRouter, createMemoryHistory } from 'vue-router';
import { productionLocaleMessages } from '@ai-ui-test-host/locales/production-messages';
import { splitChatMarkdownBlocks } from '../markdown/chat-markdown-blocks';
import { serializeTableToMarkdown } from '../markdown/chat-markdown-clipboard';

vi.mock('../markdown/chat-mermaid', () => ({
  renderChatMermaid: vi.fn(async () => '<svg data-testid="chat-mermaid-svg"></svg>'),
}));

const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: productionLocaleMessages,
});

function stubClipboard() {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

function mountContent(props: { content: string; generating?: boolean; muted?: boolean }) {
  return mount(AIMessageContent, {
    props,
    global: { plugins: [i18n] },
  });
}

describe('AIMessageContent', () => {
  it('opens a stable Knowledge document reference through its Repository route', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }],
    });
    const href = '/repository?note=kdoc_00000000-0000-4000-8000-000000000001';
    const wrapper = mount(AIMessageContent, {
      props: { content: `[Note](${href})` },
      global: { plugins: [i18n, router] },
    });
    await router.isReady();
    const pushed = vi.spyOn(router, 'push');
    await wrapper.get('a').trigger('click');
    expect(pushed).toHaveBeenCalledWith(href);
  });
  it('opens a cited Goal through the product router without navigating the Electron document', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }],
    });
    const wrapper = mount(AIMessageContent, {
      props: { content: '[Orchard](/goals/goal-123)' },
      global: { plugins: [i18n, router] },
    });
    await router.isReady();
    const pushed = vi.spyOn(router, 'push');
    await wrapper.get('a').trigger('click');
    expect(pushed).toHaveBeenCalledWith('/goals/goal-123');
  });
  it('renders assistant markdown as readable structured content', () => {
    const wrapper = mountContent({
      content: '## Plan\n\n- First\n- Second\n\n`pnpm test`',
    });

    expect(wrapper.get('[data-testid="ai-message-markdown"] h2').text()).toBe('Plan');
    expect(wrapper.findAll('[data-testid="ai-message-markdown"] li')).toHaveLength(2);
    expect(wrapper.get('[data-testid="ai-message-markdown"] code').text()).toBe('pnpm test');
  });

  it('throttles Markdown work while generating and flushes terminal content immediately', async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mountContent({ content: '# Start', generating: true });

      await wrapper.setProps({ content: '## Streaming', generating: true });
      expect(wrapper.find('h1').text()).toBe('Start');
      expect(wrapper.find('h2').exists()).toBe(false);

      await vi.advanceTimersByTimeAsync(120);
      expect(wrapper.get('h2').text()).toBe('Streaming');

      await wrapper.setProps({
        content: '## Final\n\n**done**',
        generating: false,
      });
      expect(wrapper.get('h2').text()).toBe('Final');
      expect(wrapper.get('strong').text()).toBe('done');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps finished blocks mounted while the reply streams', async () => {
    vi.useFakeTimers();
    try {
      const wrapper = mountContent({ content: '## First\n\nbody', generating: true });
      const firstBlock = wrapper.get('[data-chat-block="0"]').element;
      const firstHtml = firstBlock.innerHTML;

      await wrapper.setProps({
        content: '## First\n\nbody\n\nsecond paragraph',
        generating: true,
      });
      await vi.advanceTimersByTimeAsync(120);
      await nextTick();

      expect(wrapper.findAll('[data-chat-block]')).toHaveLength(3);
      expect(wrapper.get('[data-chat-block="0"]').element).toBe(firstBlock);
      expect(firstBlock.innerHTML).toBe(firstHtml);
      expect(wrapper.get('[data-chat-block="1"]').text()).toBe('body');
      expect(wrapper.get('[data-chat-block="2"]').text()).toBe('second paragraph');

      // A half-written fence and a continued list item never break the block pass.
      await wrapper.setProps({
        content: '## First\n\nbody\n\n```ts\nconst answer = 1',
        generating: true,
      });
      await vi.advanceTimersByTimeAsync(120);
      await nextTick();
      expect(wrapper.get('[data-chat-block="2"] pre code').text()).toBe('const answer = 1');

      await wrapper.setProps({
        content: '## First\n\nbody\n\n- item\n  continued',
        generating: true,
      });
      await vi.advanceTimersByTimeAsync(120);
      await nextTick();
      expect(wrapper.get('[data-chat-block="1"] li').text()).toContain('item');
    } finally {
      vi.useRealTimers();
    }
  });

  it('splits Markdown only where every open block is closed', () => {
    expect(splitChatMarkdownBlocks('## A\n\ntext\n\n### B')).toEqual([
      '## A\n\n',
      'text\n\n',
      '### B',
    ]);
    expect(splitChatMarkdownBlocks('```ts\nconst a = 1\n```\n\nnext')).toEqual([
      '```ts\nconst a = 1\n```\n\n',
      'next',
    ]);
    expect(
      splitChatMarkdownBlocks(
        '<details>\n<summary>More</summary>\n\nhidden\n\n</details>\n\nafter',
      ),
    ).toEqual(['<details>\n<summary>More</summary>\n\nhidden\n\n</details>\n\n', 'after']);
    // Link definitions and CRLF text read across the whole document.
    expect(splitChatMarkdownBlocks('[ref]: https://example.com\n\ntext')).toBeNull();
    expect(splitChatMarkdownBlocks('a\r\n\r\nb')).toBeNull();
  });

  it('renders a copyable code block with its language label', async () => {
    const writeText = stubClipboard();
    const wrapper = mountContent({ content: '```ts\nconst answer = 42\n```' });

    expect(wrapper.get('[data-chat-code]').attributes('data-language')).toBe('ts');
    expect(wrapper.get('[data-chat-code] .ai-chat-code-label').text()).toBe('ts');

    await wrapper.get('[data-chat-copy-code]').trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith('const answer = 42');
  });

  it('copies a whole table as Markdown', async () => {
    const writeText = stubClipboard();
    const wrapper = mountContent({
      content: '| Name | State |\n| --- | --- |\n| Task | Ready |',
    });

    await wrapper.get('[data-chat-copy-table]').trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith('| Name | State |\n| --- | --- |\n| Task | Ready |');
  });

  it('serializes table alignment from the rendered cells', () => {
    const table = document.createElement('table');
    table.innerHTML =
      '<thead><tr><th style="text-align: right">A</th><th style="text-align: center">B</th></tr></thead>' +
      '<tbody><tr><td>1</td><td>2</td></tr></tbody>';
    expect(serializeTableToMarkdown(table)).toBe('| A | B |\n| ---: | :---: |\n| 1 | 2 |');
  });

  it('renders a collapsible details block with its body', () => {
    const wrapper = mountContent({
      content: '<details>\n<summary>More</summary>\n\n**hidden**\n\n</details>',
    });

    const details = wrapper.get('details[data-chat-details]');
    expect(details.element.hasAttribute('open')).toBe(false);
    expect(details.get('summary').text()).toBe('More');
    expect(details.get('strong').text()).toBe('hidden');
  });

  it('renders Mermaid fences lazily into the diagram body', async () => {
    const wrapper = mountContent({ content: '```mermaid\ngraph TD; A-->B\n```' });

    const figure = wrapper.get('[data-chat-mermaid]');
    expect(figure.attributes('data-mermaid-source')).toBe(encodeURIComponent('graph TD; A-->B\n'));
    await flushPromises();
    await nextTick();
    expect(wrapper.get('[data-chat-mermaid] [data-mermaid-diagram] svg').exists()).toBe(true);
  });

  it('zooms images through the gallery', async () => {
    const wrapper = mountContent({ content: '![Chart](/assets/chart.png)' });

    await wrapper.get('img[data-chat-image]').trigger('click');
    const gallery = document.querySelector('[data-testid="ai-chat-image-gallery"]');
    expect(gallery).not.toBeNull();
    expect(gallery?.querySelector('img')?.getAttribute('src')).toBe('/assets/chart.png');

    const close = gallery?.querySelector<HTMLButtonElement>(
      'button[aria-label="Close image preview"]',
    );
    close?.click();
    await nextTick();
    expect(document.querySelector('[data-testid="ai-chat-image-gallery"]')).toBeNull();
  });

  it('does not execute or preserve raw html from assistant output', () => {
    const wrapper = mountContent({
      content: '<script>alert(1)</script> **safe** [bad](javascript:alert(1))',
    });

    expect(wrapper.find('script').exists()).toBe(false);
    expect(wrapper.get('[data-testid="ai-message-markdown"] strong').text()).toBe('safe');
    expect(wrapper.find('a').exists()).toBe(false);
  });
});

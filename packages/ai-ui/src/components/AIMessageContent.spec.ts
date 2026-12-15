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

  it('presents external links with a favicon and safe open while keeping internal links routed', () => {
    const wrapper = mountContent({
      content:
        '[公告](https://example.com/announcement) and [Task](/tasks/task-123) and [Wiki](http://localhost:3000/doc)',
    });

    const external = wrapper.get('a.ai-chat-external-link');
    expect(external.attributes('href')).toBe('https://example.com/announcement');
    expect(external.attributes('target')).toBe('_blank');
    expect(external.attributes('rel')).toBe('noopener noreferrer');
    expect(external.get('img[data-chat-link-favicon-image]').attributes('src')).toBe(
      'https://example.com/favicon.ico',
    );

    const internal = wrapper.get('a[href="/tasks/task-123"]');
    expect(internal.classes()).not.toContain('ai-chat-external-link');
    expect(internal.attributes('target')).toBeUndefined();
    expect(internal.find('[data-chat-link-favicon]').exists()).toBe(false);

    // Loopback hosts stay unfetchable; the link still opens safely.
    const local = wrapper.get('a[href="http://localhost:3000/doc"]');
    expect(local.classes()).toContain('ai-chat-external-link');
    expect(local.find('[data-chat-link-favicon]').exists()).toBe(false);
  });

  it('falls back to a globe glyph when the favicon fails to load', async () => {
    const wrapper = mountContent({ content: '[Site](https://example.com/page)' });
    const icon = wrapper.get('[data-chat-link-favicon]');
    expect(icon.find('.ai-chat-link-favicon-fallback').exists()).toBe(true);

    await wrapper.get('img[data-chat-link-favicon-image]').trigger('error');
    expect(wrapper.get('[data-chat-link-favicon]').attributes('data-favicon-state')).toBe('failed');
  });

  it('renders GFM task lists as disabled checkboxes', () => {
    const wrapper = mountContent({ content: '- [x] done\n- [ ] todo' });

    const items = wrapper.findAll('li.ai-chat-task-item');
    expect(items).toHaveLength(2);
    expect(items[0].attributes('data-chat-task-checked')).toBe('true');
    expect(items[0].get('input[type="checkbox"]').attributes('checked')).toBeDefined();
    expect(items[1].get('input[type="checkbox"]').attributes('checked')).toBeUndefined();
    expect(wrapper.text()).not.toContain('[x]');
  });

  it('renders footnote references with a definitions section and back link', () => {
    const wrapper = mountContent({
      content: 'Alpha[^1]\n\n[^1]: Footnote body.',
    });

    const reference = wrapper.get('sup.ai-chat-footnote-ref a');
    expect(reference.text()).toBe('1');
    expect(reference.attributes('href')).toBe('#ai-chat-fn-1');
    const section = wrapper.get('section[data-chat-footnotes]');
    expect(section.get('li#ai-chat-fn-1').text()).toContain('Footnote body.');
    expect(section.get('a[data-chat-footnote-backref]').attributes('href')).toBe(
      '#ai-chat-fnref-1',
    );
  });

  it('renders inline and display math with KaTeX and keeps money as text', () => {
    const wrapper = mountContent({
      content: 'Costs $34.58 and $15.00, $HOME,$PATH, and $x^2$ is math.\n\n$$\n\\frac{a}{b}\n$$',
    });

    const formulas = wrapper.findAll('.ai-chat-math');
    expect(formulas).toHaveLength(2);
    expect(formulas[0].attributes('data-chat-math')).toBe('inline');
    expect(formulas[0].find('.katex').exists()).toBe(true);
    expect(formulas[1].attributes('data-chat-math')).toBe('display');
    expect(wrapper.text()).toContain('Costs $34.58 and $15.00, $HOME,$PATH');
  });

  it('renders backslash delimiters and math fences, and leaves unclosed blocks as text', () => {
    const wrapper = mountContent({
      content: 'a \\(b^2\\) c\n\n\\[c^3\\]\n\n```math\nd^4\n```\n\n$$\n\\frac{a}{b}',
    });

    expect(wrapper.findAll('[data-chat-math="inline"]')).toHaveLength(1);
    expect(wrapper.findAll('[data-chat-math="display"]')).toHaveLength(2);
    expect(wrapper.text()).toContain('$$\n\\frac{a}{b}');
  });

  it('degrades an unknown command to red KaTeX error markup without breaking the message', () => {
    const wrapper = mountContent({ content: 'Before $\\notarealcommand{x}$ after' });

    const formula = wrapper.get('[data-chat-math="inline"]');
    expect(formula.html()).toContain('#cc0000');
    expect(formula.text()).not.toContain('$');
    expect(wrapper.text()).toContain('Before');
    expect(wrapper.text()).toContain('after');
  });

  it('keeps HTML and links in formula source inert', () => {
    const wrapper = mountContent({
      content: '$\\text{<img src=x onerror=alert(1)>}$ and $\\href{javascript:alert(1)}{x}$',
    });

    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('a').exists()).toBe(false);
    expect(wrapper.text()).toContain('<img src=x onerror=alert(1)>');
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

  it('selects the clicked occurrence of reused images and pans before paging', async () => {
    const wrapper = mountContent({
      content: '![First](/assets/chart.png) ![Last](/assets/chart.png)',
    });
    try {
      await wrapper.findAll('img[data-chat-image]')[1]!.trigger('click');
      const gallery = document.querySelector<HTMLElement>('[data-testid="ai-chat-image-gallery"]')!;
      expect(gallery.querySelector('img')?.alt).toBe('Last');
      const view = gallery.querySelector<HTMLElement>('[role="region"]')!;
      const zoom = () => gallery.querySelector('[aria-live]')?.textContent;
      const press = async (key: string) => {
        view.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        await nextTick();
      };
      await press('Enter');
      expect(zoom()).toBe('200%');
      Object.defineProperties(view, {
        scrollWidth: { value: 500, configurable: true },
        offsetWidth: { value: 200 },
      });
      const previous = view.scrollLeft;
      await press('ArrowRight');
      expect(view.scrollLeft).toBe(previous + 40);
      expect(gallery.querySelector('img')?.alt).toBe('Last');
      await press('0');
      expect(zoom()).toBe('100%');
      view.click();
      await nextTick();
      expect(zoom()).toBe('200%');
      await press('+');
      expect(zoom()).toBe('300%');
      await press('-');
      expect(zoom()).toBe('200%');
      const wheel = new WheelEvent('wheel', { ctrlKey: true, deltaY: -500, cancelable: true });
      // happy-dom WheelEvent does not inherit MouseEvent modifiers.
      Object.defineProperty(wheel, 'ctrlKey', { value: true });
      view.dispatchEvent(wheel);
      await nextTick();
      expect(wheel.defaultPrevented).toBe(true);
      expect(zoom()).toBe('800%');
      Object.defineProperty(view, 'scrollWidth', { value: 200 });
      await press('ArrowRight');
      expect(gallery.querySelector('img')?.alt).toBe('First');
      expect(zoom()).toBe('100%');
    } finally {
      wrapper.unmount();
    }
  });

  it('dismisses on a backdrop press but not a drag from the stage onto the image', async () => {
    const wrapper = mountContent({ content: '![Chart](/assets/chart.png)' });
    try {
      await wrapper.get('img[data-chat-image]').trigger('click');
      const gallery = document.querySelector<HTMLElement>('[data-testid="ai-chat-image-gallery"]')!;
      const stage = gallery.querySelector<HTMLElement>('.ai-chat-gallery-stage')!;
      const image = gallery.querySelector('img')!;
      const press = (at: HTMLElement, type: string) =>
        at.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0 }));
      press(stage, 'pointerdown');
      press(image, 'pointerup');
      stage.click();
      await nextTick();
      expect(gallery.isConnected).toBe(true);
      press(stage, 'pointerdown');
      press(stage, 'pointerup');
      stage.click();
      await nextTick();
      expect(gallery.isConnected).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('opens and closes the gallery', async () => {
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

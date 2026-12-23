/** @vitest-environment happy-dom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import zhShell from '../../locales/zh-CN/shell';
import type {
  MobileKnowledgeAvailability,
  MobileKnowledgePort,
  MobileKnowledgeReadInput,
  MobileKnowledgeReadOutcome,
  MobileKnowledgeSearchInput,
  MobileKnowledgeSearchOutcome,
  MobileKnowledgeSearchResult,
} from '../../di/mobile-knowledge';
import MobileKnowledgePage from './MobileKnowledgePage.vue';

const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  messages: { 'zh-CN': { shell: zhShell } },
});

function createPort(overrides?: Partial<MobileKnowledgePort>): MobileKnowledgePort {
  return {
    getAvailability: vi.fn(async (): Promise<MobileKnowledgeAvailability> => 'ready'),
    search: vi.fn(async (): Promise<MobileKnowledgeSearchOutcome> => ({
      status: 'ok',
      results: [],
    })),
    read: vi.fn(async (): Promise<MobileKnowledgeReadOutcome> => ({
      status: 'error',
      reason: 'read-failed',
    })),
    ...overrides,
  };
}

function mountPage(port: MobileKnowledgePort | null = createPort()): VueWrapper {
  return mount(MobileKnowledgePage, {
    props: { port },
    global: { plugins: [i18n] },
  });
}

const sampleResult: MobileKnowledgeSearchResult = {
  id: 'doc-1',
  title: 'Vue 笔记',
  excerpt: '第一行摘要\n第二行摘要\n第三行不应显示在摘要外',
  updatedAt: '2026-12-23T09:05:00.000Z',
};

function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return { promise, resolve: resolvePromise };
}

async function typeQuery(wrapper: VueWrapper, value: string): Promise<void> {
  await wrapper.get('[data-testid="mobile-knowledge-search-input"]').setValue(value);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('MobileKnowledgePage — states', () => {
  it('shows the initial prompt before any keyword is entered', async () => {
    const wrapper = mountPage();
    await flushPromises();
    expect(wrapper.attributes('data-mobile-knowledge-state')).toBe('initial');
    expect(wrapper.get('[data-testid="mobile-knowledge-state-message"]').text()).toBe(
      '输入关键词搜索桌面知识库。',
    );
    expect(wrapper.find('[data-testid="mobile-knowledge-action"]').exists()).toBe(false);
  });

  it.each([
    ['unpaired', '请先连接桌面端以查看知识库。', 'connect', '去连接'],
    ['desktop-offline', '桌面端未连接，暂时无法读取知识库。', 'retry', '重试'],
    ['no-vault', '桌面端尚未打开知识库，请先在电脑上设置。', null, null],
    ['no-permission', '当前配对无权读取知识库，请重新连接。', 'connect', '去连接'],
  ] as const)(
    'renders %s with the specified copy and action',
    async (availability, expectedText, expectedAction, expectedLabel) => {
      const port = createPort({ getAvailability: vi.fn(async () => availability) });
      const wrapper = mountPage(port);
      await flushPromises();
      expect(wrapper.attributes('data-mobile-knowledge-state')).toBe(availability);
      expect(wrapper.get('[data-testid="mobile-knowledge-state-message"]').text()).toBe(
        expectedText,
      );
      const action = wrapper.find('[data-testid="mobile-knowledge-action"]');
      if (expectedAction) {
        expect(action.exists()).toBe(true);
        expect(action.attributes('data-action')).toBe(expectedAction);
        expect(action.text()).toBe(expectedLabel);
      } else {
        expect(action.exists()).toBe(false);
      }
    },
  );

  it('treats a missing port as unpaired and emits connect', async () => {
    const wrapper = mountPage(null);
    await flushPromises();
    expect(wrapper.attributes('data-mobile-knowledge-state')).toBe('unpaired');
    await wrapper.get('[data-testid="mobile-knowledge-action"]').trigger('click');
    expect(wrapper.emitted('connect')).toHaveLength(1);
  });

  it('retries availability from offline and then runs the current query', async () => {
    const getAvailability = vi
      .fn<() => Promise<MobileKnowledgeAvailability>>()
      .mockResolvedValueOnce('desktop-offline')
      .mockResolvedValueOnce('ready');
    const search = vi.fn(async () => ({ status: 'ok' as const, results: [sampleResult] }));
    const wrapper = mountPage(createPort({ getAvailability, search }));
    await flushPromises();
    await typeQuery(wrapper, 'vue');
    await wrapper.get('[data-testid="mobile-knowledge-action"]').trigger('click');
    await flushPromises();
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ query: 'vue' }));
    expect(wrapper.findAll('[data-testid="mobile-knowledge-result"]')).toHaveLength(1);
  });

  it('shows results with title, two-line excerpt and updated time, then empty state', async () => {
    vi.useFakeTimers();
    const search = vi
      .fn<() => Promise<MobileKnowledgeSearchOutcome>>()
      .mockResolvedValueOnce({ status: 'ok', results: [sampleResult] })
      .mockResolvedValueOnce({ status: 'ok', results: [] });
    const wrapper = mountPage(createPort({ search }));
    await flushPromises();

    await typeQuery(wrapper, 'vue');
    await vi.advanceTimersByTimeAsync(299);
    expect(search).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();

    const result = wrapper.get('[data-testid="mobile-knowledge-result"]');
    expect(wrapper.get('[data-testid="mobile-knowledge-result-title"]').text()).toBe('Vue 笔记');
    const excerpt = wrapper.get('[data-testid="mobile-knowledge-result-excerpt"]');
    expect(excerpt.text()).toContain('第一行摘要');
    expect(excerpt.classes()).toContain('[-webkit-line-clamp:2]');
    expect(wrapper.get('[data-testid="mobile-knowledge-result-updated"]').text()).toBe(
      '更新于 2026-12-23 09:05',
    );
    expect(result.exists()).toBe(true);

    await typeQuery(wrapper, 'missing');
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(wrapper.attributes('data-mobile-knowledge-state')).toBe('empty');
    expect(wrapper.get('[data-testid="mobile-knowledge-state-message"]').text()).toBe(
      '未找到相关笔记。',
    );
  });
});

describe('MobileKnowledgePage — search race', () => {
  it('debounces 300ms and aborts/ignores the stale query', async () => {
    vi.useFakeTimers();
    const first = deferred<MobileKnowledgeSearchOutcome>();
    const second = deferred<MobileKnowledgeSearchOutcome>();
    const signals: Array<AbortSignal | undefined> = [];
    const search = vi
      .fn<(input: MobileKnowledgeSearchInput) => Promise<MobileKnowledgeSearchOutcome>>()
      .mockImplementationOnce((input) => {
        signals.push(input.signal);
        return first.promise;
      })
      .mockImplementationOnce((input) => {
        signals.push(input.signal);
        return second.promise;
      });
    const wrapper = mountPage(createPort({ search }));
    await flushPromises();

    await typeQuery(wrapper, 'old');
    await vi.advanceTimersByTimeAsync(300);
    expect(search).toHaveBeenCalledTimes(1);
    expect(wrapper.attributes('data-mobile-knowledge-state')).toBe('searching');

    await typeQuery(wrapper, 'new');
    expect(signals[0]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[1]?.[0].query).toBe('new');

    second.resolve({
      status: 'ok',
      results: [{ ...sampleResult, id: 'doc-new', title: 'New Note' }],
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="mobile-knowledge-result-title"]').text()).toBe('New Note');

    // Late stale response must not overwrite the newer result.
    first.resolve({
      status: 'ok',
      results: [{ ...sampleResult, id: 'doc-old', title: 'Old Note' }],
    });
    await flushPromises();
    expect(wrapper.get('[data-testid="mobile-knowledge-result-title"]').text()).toBe('New Note');
  });
});

describe('MobileKnowledgePage — reading and return', () => {
  it('opens read-only markdown, returns with keyword and scroll preserved', async () => {
    vi.useFakeTimers();
    const markdown = [
      '# Heading',
      '<script>alert(1)</script>',
      '![remote](https://evil.example/a.png)',
      '[local](/etc/passwd)',
      '[web](https://example.com)',
    ].join('\n\n');
    const read = vi.fn(async (): Promise<MobileKnowledgeReadOutcome> => ({
      status: 'ok',
      document: { id: 'doc-1', title: 'Vue 笔记', markdown, updatedAt: '2026-12-23T09:05:00.000Z' },
    }));
    const search = vi.fn(async () => ({ status: 'ok' as const, results: [sampleResult] }));
    const wrapper = mountPage(createPort({ search, read }));
    await flushPromises();

    await typeQuery(wrapper, 'vue');
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    const scroll = wrapper.get('[data-testid="mobile-knowledge-search-scroll"]')
      .element as HTMLElement;
    scroll.scrollTop = 120;
    await wrapper.get('[data-testid="mobile-knowledge-result"]').trigger('click');
    await flushPromises();

    expect(read).toHaveBeenCalledWith(expect.objectContaining({ documentId: 'doc-1' }));
    expect(wrapper.find('[data-testid="mobile-knowledge-reader"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="mobile-knowledge-reader-title"]').text()).toBe('Vue 笔记');
    const content = wrapper.get('[data-testid="mobile-knowledge-reader-content"]').html();
    expect(content).toContain('Heading');
    expect(content).not.toContain('<script');
    expect(content).not.toContain('<img');
    expect(content).not.toContain('href="/etc/passwd"');
    expect(content).not.toContain('src=');
    expect(content).toContain('target="_blank"');

    await wrapper.get('[data-testid="mobile-knowledge-reader-back"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-testid="mobile-knowledge-reader"]').exists()).toBe(false);
    expect(
      (wrapper.get('[data-testid="mobile-knowledge-search-input"]').element as HTMLInputElement)
        .value,
    ).toBe('vue');
    expect(
      (wrapper.get('[data-testid="mobile-knowledge-search-scroll"]').element as HTMLElement)
        .scrollTop,
    ).toBe(120);
  });

  it('shows document-invalid with search-again and read-failed with retry', async () => {
    vi.useFakeTimers();
    const read = vi
      .fn<(input: MobileKnowledgeReadInput) => Promise<MobileKnowledgeReadOutcome>>()
      .mockResolvedValueOnce({ status: 'error', reason: 'document-invalid' })
      .mockResolvedValueOnce({ status: 'error', reason: 'read-failed' });
    const search = vi.fn(async () => ({ status: 'ok' as const, results: [sampleResult] }));
    const wrapper = mountPage(createPort({ search, read }));
    await flushPromises();

    await typeQuery(wrapper, 'vue');
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    await wrapper.get('[data-testid="mobile-knowledge-result"]').trigger('click');
    await flushPromises();

    expect(
      wrapper.get('[data-testid="mobile-knowledge-reader"]').attributes('data-reader-state'),
    ).toBe('document-invalid');
    expect(wrapper.text()).toContain('笔记已移动或更新，请重新搜索。');

    await wrapper.get('[data-testid="mobile-knowledge-reader-search-again"]').trigger('click');
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(wrapper.find('[data-testid="mobile-knowledge-reader"]').exists()).toBe(false);
    expect(search).toHaveBeenCalledTimes(2);

    await wrapper.get('[data-testid="mobile-knowledge-result"]').trigger('click');
    await flushPromises();
    expect(
      wrapper.get('[data-testid="mobile-knowledge-reader"]').attributes('data-reader-state'),
    ).toBe('read-failed');
    expect(wrapper.text()).toContain('暂时无法打开笔记，请重试。');

    read.mockResolvedValueOnce({
      status: 'ok',
      document: { id: 'doc-1', title: 'Vue 笔记', markdown: 'Recovered' },
    });
    await wrapper.get('[data-testid="mobile-knowledge-reader-retry"]').trigger('click');
    await flushPromises();
    expect(
      wrapper.get('[data-testid="mobile-knowledge-reader"]').attributes('data-reader-state'),
    ).toBe('ready');
    expect(wrapper.get('[data-testid="mobile-knowledge-reader-content"]').text()).toContain(
      'Recovered',
    );
  });

  it('clears in-memory results when availability becomes blocked', async () => {
    vi.useFakeTimers();
    const search = vi
      .fn<() => Promise<MobileKnowledgeSearchOutcome>>()
      .mockResolvedValueOnce({ status: 'ok', results: [sampleResult] })
      .mockResolvedValueOnce({ status: 'error', reason: 'unpaired' });
    const wrapper = mountPage(createPort({ search }));
    await flushPromises();

    await typeQuery(wrapper, 'vue');
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(wrapper.findAll('[data-testid="mobile-knowledge-result"]')).toHaveLength(1);

    // Unpair/account switch surfaces through the port; cached results are dropped.
    await typeQuery(wrapper, 'vue 2');
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(wrapper.attributes('data-mobile-knowledge-state')).toBe('unpaired');
    expect(wrapper.findAll('[data-testid="mobile-knowledge-result"]')).toHaveLength(0);
  });
});

describe('MobileKnowledgePage — no write entry points', () => {
  it('renders only read/search controls and no editing entry points', async () => {
    vi.useFakeTimers();
    const search = vi.fn(async () => ({ status: 'ok' as const, results: [sampleResult] }));
    const read = vi.fn(async (): Promise<MobileKnowledgeReadOutcome> => ({
      status: 'ok',
      document: { id: 'doc-1', title: 'Vue 笔记', markdown: '# Body' },
    }));
    const wrapper = mountPage(createPort({ search, read }));
    await flushPromises();
    await typeQuery(wrapper, 'vue');
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();

    const searchButtons = wrapper
      .findAll('button')
      .map((button) => button.attributes('data-testid'));
    expect(searchButtons).toEqual(['mobile-knowledge-back', 'mobile-knowledge-result']);
    expect(wrapper.text()).not.toMatch(/编辑|新建|删除|保存|重命名|上传|改写/);

    await wrapper.get('[data-testid="mobile-knowledge-result"]').trigger('click');
    await flushPromises();
    const readerButtons = wrapper
      .findAll('button')
      .map((button) => button.attributes('data-testid'));
    expect(readerButtons).toEqual(['mobile-knowledge-reader-back']);
    expect(wrapper.text()).not.toMatch(/编辑|新建|删除|保存|重命名|上传|改写/);

    const pageSource = readFileSync(resolve(__dirname, './MobileKnowledgePage.vue'), 'utf8');
    const readerSource = readFileSync(resolve(__dirname, './MobileKnowledgeReader.vue'), 'utf8');
    expect(pageSource).not.toMatch(/download|upload|persist|localStorage|sessionStorage/i);
    expect(readerSource).not.toMatch(/contenteditable|textarea|download|upload/i);
  });
});

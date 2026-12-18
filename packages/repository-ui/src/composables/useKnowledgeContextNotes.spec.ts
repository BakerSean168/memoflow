import { webcrypto } from 'node:crypto';
import { defineComponent, h } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ok } from '@memoflow/transport-contracts/result';
import { REPOSITORY_UI_HOST_KEY } from '../repository-ui-host';
import { createRepositoryUiHost } from '@repository-ui-test-host/di/repository-ui-host';
import { DESKTOP_BRIDGE_KEY, REPOSITORY_SERVICE_KEY } from '@repository-ui-test-host/di/keys';
import { useKnowledgeContextNotes } from './useKnowledgeContextNotes';

const repositoryHost = createRepositoryUiHost();

function host(service: object, desktop: boolean) {
  let context!: ReturnType<typeof useKnowledgeContextNotes>;
  const wrapper = mount(
    defineComponent({
      setup: () => {
        context = useKnowledgeContextNotes();
        return () => h('div');
      },
    }),
    {
      global: {
        provide: {
          [REPOSITORY_UI_HOST_KEY as symbol]: repositoryHost,
          [REPOSITORY_SERVICE_KEY as symbol]: service,
          ...(desktop ? { [DESKTOP_BRIDGE_KEY as symbol]: {} } : {}),
        },
      },
    },
  );
  return { context, wrapper };
}
async function search(context: ReturnType<typeof useKnowledgeContextNotes>, query: string) {
  context.search(query);
  await vi.advanceTimersByTimeAsync(180);
  await vi.waitFor(() => expect(context.isLoading.value).toBe(false));
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('crypto', webcrypto);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('knowledge context candidates', () => {
  it('finds ordinary Markdown outside the recent twenty by path and alias, without writes', async () => {
    const service = {
      listKnowledgeNotes: vi.fn(async () =>
        ok({
          items: [
            {
              bindingId: 'local-1',
              title: 'Older ordinary note',
              relativePath: 'archive/rare-subject.md',
              updatedAt: 1,
              documentId: null,
              contentHash: 'b'.repeat(64),
            },
          ],
          complete: true,
        }),
      ),
    };
    const { context, wrapper } = host(service, true);
    await search(context, 'rare-subject');
    expect(context.notes.value).toEqual([
      expect.objectContaining({
        title: 'Older ordinary note',
        source: {
          kind: 'local_vault',
          bindingId: 'local-1',
          relativePath: 'archive/rare-subject.md',
          contentHash: 'b'.repeat(64),
        },
      }),
    ]);
    await search(context, '独特别名');
    expect(context.notes.value).toHaveLength(1);
    expect(service.listKnowledgeNotes).toHaveBeenCalledTimes(2);
    expect(service.listKnowledgeNotes).toHaveBeenLastCalledWith({
      query: '独特别名',
      limit: 12,
      preview: true,
    });
    context.cancel();
    await search(context, 'rare-subject');
    expect(service.listKnowledgeNotes).toHaveBeenCalledTimes(3);
    wrapper.unmount();
  });
  it('queries Web at the source and ignores a late response from a previous query', async () => {
    let resolveOld!: (value: unknown) => void;
    const old = new Promise((resolve) => {
      resolveOld = resolve;
    });
    const candidate = {
      connectionId: 'remote-1',
      title: 'New result',
      relativePath: 'notes/new.md',
      contentHash: 'c'.repeat(64),
      updatedAt: 1,
    };
    const list = vi
      .fn()
      .mockReturnValueOnce(old)
      .mockResolvedValueOnce(ok({ notes: [candidate] }));
    const { context, wrapper } = host({ listKnowledgeNoteProjections: list }, false);
    context.search('old');
    await vi.advanceTimersByTimeAsync(180);
    await search(context, 'new');
    expect(list.mock.calls[0]?.[1]?.signal.aborted).toBe(true);
    expect(list).toHaveBeenLastCalledWith(
      { query: 'new', limit: 12 },
      { signal: expect.any(AbortSignal) },
    );
    resolveOld(ok({ notes: [{ ...candidate, title: 'Old result' }] }));
    await flushPromises();
    expect(context.notes.value[0]?.title).toBe('New result');
    wrapper.unmount();
  });
});

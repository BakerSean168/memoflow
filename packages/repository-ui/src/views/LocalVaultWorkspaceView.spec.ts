import { defineComponent, h, KeepAlive, reactive, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fail, ok } from '@memoflow/transport-contracts/result';
import { REPOSITORY_SERVICE_KEY } from '@repository-ui-test-host/di/keys';
import repository from '@repository-ui-test-host/locales/en-US/repository';
import { REPOSITORY_UI_HOST_KEY } from '../repository-ui-host';
import type { KnowledgeBusinessLinks } from '../repository-ui-host';
import { createRepositoryUiHost } from '@repository-ui-test-host/di/repository-ui-host';
import LocalVaultWorkspaceView from './LocalVaultWorkspaceView.vue';
const repositoryHost = createRepositoryUiHost();
const routerMocks = vi.hoisted(() => ({ replace: vi.fn(async () => undefined) }));
const route = reactive({ name: 'repository', query: {} as Record<string, string> });
vi.mock('vue-router', () => ({ useRoute: () => route, useRouter: () => routerMocks }));
const Button = defineComponent({
  props: ['disabled'],
  setup:
    (props, { slots, attrs }) =>
    () =>
      h('button', { ...attrs, disabled: props.disabled }, slots.default?.()),
});
const binding = {
  id: 'vault-1',
  knowledgeSpaceId: 'space-1',
  localProfileId: 'profile-1',
  rootPath: '/vault',
  displayName: 'Thought Forest',
  boundAt: 1,
  detachedAt: null,
};
const note = {
  knowledgeDocumentId: 'document-1',
  relativePath: 'notes/saved.md',
  title: 'Saved note',
  excerpt: '',
  contentHash: 'hash',
  aliases: [],
  tags: [],
  outgoingLinks: [],
  size: 10,
  updatedAt: 1,
};
const Filter = defineComponent({
  props: ['modelValue', 'options'],
  emits: ['update:modelValue'],
  setup:
    (props, { emit, attrs }) =>
    () =>
      h(
        'select',
        {
          'data-testid': attrs['test-id'],
          value: props.modelValue,
          onChange: (event: Event) =>
            emit('update:modelValue', (event.target as HTMLSelectElement).value),
        },
        props.options.map((option: { value: string; label: string }) =>
          h('option', { value: option.value }, option.label),
        ),
      ),
});
function service(state = 'Available') {
  return {
    getLocalVaultBinding: vi.fn(async () =>
      ok({ binding, health: { bindingId: binding.id, state, observedAt: 1, detail: null } }),
    ),
    listLocalVaultWrites: vi.fn(async () =>
      ok([
        {
          documentId: 'document-1',
          title: 'Saved note',
          relativePath: 'notes/saved.md',
          createdAt: 1000,
        },
      ]),
    ),
    listKnowledgeNotes: vi.fn(async () =>
      ok({
        items: [
          {
            ...note,
            sourceKind: 'local-vault',
            bindingId: binding.id,
            knowledgeSpaceId: binding.knowledgeSpaceId,
            documentId: note.knowledgeDocumentId,
          },
        ],
        complete: true,
      }),
    ),
    scanLocalVault: vi.fn(async () => ok({ binding, health: { state }, notes: [note] })),
    getLocalVaultGitChanges: vi.fn(async () =>
      ok({
        bindingId: binding.id,
        state: 'ready',
        observedAt: 1,
        changes: [
          { relativePath: 'notes/saved.md', status: 'modified' },
          { relativePath: 'notes/new.md', status: 'added' },
          { relativePath: 'notes/deleted.md', status: 'deleted' },
        ],
      }),
    ),
    openLocalVaultInObsidian: vi.fn(async () => ok(undefined)),
  };
}
function businessLinks(
  links: KnowledgeBusinessLinks['links'],
  failures: KnowledgeBusinessLinks['failures'] = [],
) {
  return { links, failures };
}
function goalLink(
  overrides: Partial<KnowledgeBusinessLinks['links'][number]> = {},
): KnowledgeBusinessLinks['links'][number] {
  return {
    documentId: 'document-1',
    subjectType: 'goal',
    subjectId: 'goal-1',
    title: 'Build a calmer workspace',
    state: 'resolved',
    reason: null,
    ...overrides,
  };
}
function linksRead(
  links: KnowledgeBusinessLinks['links'],
  failures: KnowledgeBusinessLinks['failures'] = [],
) {
  const read = vi.fn(async () => businessLinks(links, failures));
  vi.spyOn(repositoryHost, 'useKnowledgeBusinessLinks').mockReturnValue(read);
  return read;
}
function options(api: ReturnType<typeof service>) {
  return {
    global: {
      plugins: [
        createI18n({
          legacy: false,
          locale: 'en-US',
          missingWarn: false,
          fallbackWarn: false,
          messages: { 'en-US': { repository } },
        }),
      ],
      provide: {
        [REPOSITORY_UI_HOST_KEY as symbol]: repositoryHost,
        [REPOSITORY_SERVICE_KEY as symbol]: api,
      },
      stubs: { Button, ProductSingleSelectFilter: Filter },
    },
  };
}
beforeEach(() => {
  route.name = 'repository';
  route.query = {};
  vi.clearAllMocks();
  linksRead([goalLink()]);
});
afterEach(() => vi.restoreAllMocks());
describe('Local Vault connection workspace', () => {
  it('shows linked and changed notes and opens the original note in Obsidian', async () => {
    const api = service();
    const wrapper = mount(LocalVaultWorkspaceView, options(api));
    await flushPromises();
    expect(wrapper.get('[data-note-path="notes"] button').attributes('aria-expanded')).toBe(
      'false',
    );
    expect(wrapper.find('[data-note-path="notes/saved.md"]').exists()).toBe(false);
    await wrapper.get('[data-note-path="notes"] button').trigger('click');
    expect(wrapper.text()).toContain('saved');
    expect(wrapper.text()).not.toContain('Saved note');
    expect(wrapper.find('input').exists()).toBe(false);
    await wrapper
      .get('[data-note-path="notes/saved.md"] [data-testid="knowledge-note-open"]')
      .trigger('click');
    await flushPromises();
    expect(api.openLocalVaultInObsidian).toHaveBeenCalledWith({ relativePath: 'notes/saved.md' });
    expect(api.listKnowledgeNotes).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
  it('renders the default tree with names only and the linked filter as a relation index', async () => {
    const api = service();
    const wrapper = mount(LocalVaultWorkspaceView, options(api));
    await flushPromises();
    expect(wrapper.get('[data-note-path="notes"]').text()).toBe('notes');
    // Folders start collapsed, so no note row is in the DOM until it is opened.
    expect(wrapper.findAll('[data-note-path$=".md"]')).toHaveLength(0);
    await wrapper.get('[data-note-path="notes"] button').trigger('click');
    const note = wrapper.get('[data-note-path="notes/saved.md"]');
    expect(note.text()).toBe('saved');
    expect(note.text()).not.toContain('Saved note');
    expect(note.text()).not.toContain('notes/saved.md');
    expect(note.find('[data-change-status]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Build a calmer workspace');
    await wrapper.get('select').setValue('linked');
    const linked = wrapper.get('[data-note-path="notes/saved.md"]');
    expect(linked.text()).toContain('saved');
    expect(linked.text()).toContain('Build a calmer workspace');
    expect(linked.get('[data-link-state="resolved"]').attributes('data-link-type')).toBe('goal');
    expect(linked.find('[data-change-status]').exists()).toBe(false);
    wrapper.unmount();
  });
  it('keeps an unreachable Goal edge as a tombstone in the relation index', async () => {
    linksRead([
      goalLink({ state: 'missing', title: 'goal-1', reason: 'goal-not-found' }),
      {
        documentId: 'document-1',
        subjectType: 'external',
        subjectId: 'bodysense.body/bodysense.body/assessment/assessment-1',
        title: 'bodysense.body/assessment/assessment-1',
        state: 'resolved',
        reason: null,
      },
    ]);
    const wrapper = mount(LocalVaultWorkspaceView, options(service()));
    await flushPromises();
    await wrapper.get('select').setValue('linked');
    const row = wrapper.get('[data-note-path="notes/saved.md"]');
    const tombstone = row.get('[data-link-state="missing"]');
    expect(tombstone.text()).toContain('goal-1');
    expect(tombstone.text()).toContain(repository.workspace.linkMissing);
    expect(tombstone.attributes('title')).toContain(repository.workspace.linkMissingReason);
    expect(row.get('[data-link-type="external"]').text()).toContain('assessment-1');
    wrapper.unmount();
  });
  it('keeps the folders the user opened when the collection reloads', async () => {
    const api = service();
    const show = ref(true);
    const Host = defineComponent({
      setup: () => () =>
        h(KeepAlive, null, { default: () => (show.value ? h(LocalVaultWorkspaceView) : null) }),
    });
    const wrapper = mount(Host, options(api));
    await flushPromises();
    await wrapper.get('[data-note-path="notes"] button').trigger('click');
    expect(wrapper.find('[data-note-path="notes/saved.md"]').exists()).toBe(true);
    show.value = false;
    await flushPromises();
    show.value = true;
    await flushPromises();
    expect(api.listKnowledgeNotes).toHaveBeenCalledTimes(2);
    // The refreshed tree starts from the user's state, not from all-collapsed.
    expect(wrapper.find('[data-note-path="notes/saved.md"]').exists()).toBe(true);
    wrapper.unmount();
  });
  it('shows Git status without offering an inline diff and without requesting one', async () => {
    const api = service();
    const wrapper = mount(LocalVaultWorkspaceView, options(api));
    await flushPromises();
    expect(wrapper.find('[data-testid^="knowledge-note-diff"]').exists()).toBe(false);
    expect(wrapper.find('[data-change-status="modified"]').exists()).toBe(false);
    await wrapper.get('select').setValue('changes');
    expect(wrapper.find('[data-change-status="modified"]').exists()).toBe(true);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    wrapper.unmount();
  });
  it('shows deleted entries only in changes without an open action', async () => {
    const api = service();
    const wrapper = mount(LocalVaultWorkspaceView, options(api));
    await flushPromises();
    expect(wrapper.findAll('[data-note-path$=".md"]')).toHaveLength(0);
    expect(wrapper.find('[data-note-path="notes/deleted.md"]').exists()).toBe(false);
    await wrapper.get('[data-note-path="notes"] button').trigger('click');
    expect(wrapper.findAll('[data-note-path$=".md"]')).toHaveLength(1);
    await wrapper.get('select').setValue('linked');
    expect(wrapper.findAll('[data-note-path$=".md"]')).toHaveLength(1);
    expect(wrapper.find('[data-note-path="notes/saved.md"]').exists()).toBe(true);
    await wrapper.get('select').setValue('changes');
    expect(wrapper.findAll('[data-note-path$=".md"]')).toHaveLength(2);
    expect(
      wrapper
        .get('[data-note-path="notes/deleted.md"] [data-testid="knowledge-note-open"]')
        .attributes('disabled'),
    ).toBeDefined();
    wrapper.unmount();
  });
  it('retains linked notes when the Git read fails instead of claiming a clean workspace', async () => {
    const api = service();
    api.getLocalVaultGitChanges.mockResolvedValueOnce(
      fail({ code: 'INTERNAL_ERROR', message: 'Unavailable' }) as never,
    );
    const wrapper = mount(LocalVaultWorkspaceView, options(api));
    await flushPromises();
    await wrapper.get('[data-note-path="notes"] button').trigger('click');
    expect(wrapper.text()).toContain('saved');
    expect(wrapper.text()).toContain(repository.workspace.gitUnavailable);
    expect(wrapper.find('[data-testid="knowledge-notes-empty"]').exists()).toBe(false);
    wrapper.unmount();
  });
  it('keeps successful links and the Git change marks when one link read fails', async () => {
    const api = service();
    linksRead(
      [goalLink()],
      [{ stage: 'relations', code: 'INTERNAL_ERROR', documentId: 'document-9' }],
    );
    const wrapper = mount(LocalVaultWorkspaceView, options(api));
    await flushPromises();
    expect(wrapper.get('[data-testid="knowledge-links-error"]').text()).toContain(
      repository.workspace.linksPartiallyUnavailable,
    );
    await wrapper.get('[data-note-path="notes"] button').trigger('click');
    expect(wrapper.find('[data-note-path="notes/saved.md"]').exists()).toBe(true);
    await wrapper.get('select').setValue('changes');
    expect(wrapper.find('[data-change-status="modified"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain(repository.workspace.gitUnavailable);
    expect(wrapper.find('[data-testid="knowledge-notes-empty"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-testid="knowledge-links-retry"]')).toHaveLength(1);
    await wrapper.get('select').setValue('linked');
    expect(wrapper.findAll('[data-note-path$=".md"]')).toHaveLength(1);
    expect(
      wrapper.get('[data-testid="knowledge-links-retry"]').attributes('disabled'),
    ).toBeUndefined();
    wrapper.unmount();
  });
  it('preserves every diagnostic field in the renderer log message without user content', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failures = [
      { stage: 'relations', code: 'INTERNAL_ERROR', documentId: 'document-9' },
      {
        stage: 'goal-title',
        code: 'SERVICE_UNAVAILABLE',
        documentId: 'document-1',
        subjectId: 'goal-1',
      },
      { stage: 'read', code: 'TIMEOUT' },
    ] as const;
    linksRead(
      [],
      [...failures].map((failure) => ({
        ...failure,
        message: 'private note contents',
        relativePath: '/private/note.md',
      })),
    );
    const wrapper = mount(LocalVaultWorkspaceView, options(service()));
    await flushPromises();
    const calls = warn.mock.calls.filter(([message]) =>
      String(message).startsWith('[knowledge-business-links]'),
    );
    expect(calls).toHaveLength(1);
    // Main receives Chromium's message string, not extra console arguments.
    expect(calls[0]).toHaveLength(1);
    const message = String(calls[0][0]);
    expect(message).not.toContain('[object Object]');
    expect(message).not.toContain('private');
    const payload = JSON.parse(message.slice(message.indexOf('{')));
    expect(payload).toEqual({ bindingId: binding.id, documentCount: 1, failures });
    wrapper.unmount();
  });
  it('retries only the business link read and recovers the notice', async () => {
    const api = service();
    const read = linksRead(
      [goalLink()],
      [{ stage: 'relations', code: 'INTERNAL_ERROR', documentId: 'document-9' }],
    );
    const wrapper = mount(LocalVaultWorkspaceView, options(api));
    await flushPromises();
    await wrapper.get('[data-note-path="notes"] button').trigger('click');
    expect(read).toHaveBeenCalledTimes(1);
    expect(api.listKnowledgeNotes).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce(businessLinks([goalLink()]));
    await wrapper.get('[data-testid="knowledge-links-retry"]').trigger('click');
    await flushPromises();
    expect(read).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-testid="knowledge-links-error"]').exists()).toBe(false);
    expect(api.listKnowledgeNotes).toHaveBeenCalledTimes(1);
    expect(api.getLocalVaultGitChanges).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-note-path="notes/saved.md"]').exists()).toBe(true);
    wrapper.unmount();
  });
  it('reports a whole failed link read without dropping the notes and Git marks', async () => {
    const api = service();
    linksRead([], [{ stage: 'read', code: 'INTERNAL_ERROR' }]);
    const wrapper = mount(LocalVaultWorkspaceView, options(api));
    await flushPromises();
    expect(wrapper.get('[data-testid="knowledge-links-error"]').text()).toContain(
      repository.workspace.linksUnavailable,
    );
    await wrapper.get('[data-note-path="notes"] button').trigger('click');
    expect(wrapper.text()).toContain('saved');
    await wrapper.get('select').setValue('changes');
    expect(wrapper.find('[data-change-status="modified"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="knowledge-notes-empty"]').exists()).toBe(false);
    wrapper.unmount();
  });
  it('keeps an unavailable binding visible for repair', async () => {
    const api = service('Missing');
    const wrapper = mount(LocalVaultWorkspaceView, options(api));
    await flushPromises();
    expect(wrapper.text()).toContain(repository.hub.localUnavailable);
    expect(wrapper.find('[data-testid="local-vault-menu"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="knowledge-note-open"]').exists()).toBe(false);
    expect(api.listLocalVaultWrites).not.toHaveBeenCalled();
    wrapper.unmount();
  });
  it('does not reinterpret a historic source link in a different Vault', async () => {
    route.query = { notePath: 'notes/saved.md', sourceBindingId: 'old-vault' };
    const api = service();
    const wrapper = mount(LocalVaultWorkspaceView, options(api));
    await flushPromises();
    expect(api.openLocalVaultInObsidian).not.toHaveBeenCalled();
    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    wrapper.unmount();
  });
  it('only the active KeepAlive page consumes a note link and refreshes on return', async () => {
    const show = ref(true);
    const api = service();
    const Host = defineComponent({
      setup: () => () =>
        h(KeepAlive, null, { default: () => (show.value ? h(LocalVaultWorkspaceView) : null) }),
    });
    const wrapper = mount(Host, options(api));
    await flushPromises();
    show.value = false;
    await flushPromises();
    route.query = { note: 'document-1' };
    await flushPromises();
    expect(api.openLocalVaultInObsidian).not.toHaveBeenCalled();
    show.value = true;
    await flushPromises();
    expect(api.getLocalVaultBinding).toHaveBeenCalledTimes(2);
    expect(api.openLocalVaultInObsidian).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });
  it('restarts an interrupted first load when the cached page becomes active again', async () => {
    let finish!: (value: unknown) => void;
    const api = service();
    api.getLocalVaultBinding.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }) as never,
    );
    const show = ref(true);
    const Host = defineComponent({
      setup: () => () =>
        h(KeepAlive, null, { default: () => (show.value ? h(LocalVaultWorkspaceView) : null) }),
    });
    const wrapper = mount(Host, options(api));
    await flushPromises();
    show.value = false;
    await flushPromises();
    finish(ok({ binding, health: { bindingId: binding.id, state: 'Available' } }));
    await flushPromises();
    show.value = true;
    await flushPromises();
    expect(api.getLocalVaultBinding).toHaveBeenCalledTimes(2);
    expect(wrapper.find('[data-note-path="notes"]').exists()).toBe(true);
    wrapper.unmount();
  });
  it('tells the user when the note scan is incomplete', async () => {
    const api = service();
    api.listKnowledgeNotes.mockResolvedValueOnce(
      ok({
        items: [
          {
            ...note,
            sourceKind: 'local-vault',
            bindingId: binding.id,
            knowledgeSpaceId: binding.knowledgeSpaceId,
            documentId: note.knowledgeDocumentId,
          },
        ],
        complete: false,
        skippedCount: 3,
      }),
    );
    const wrapper = mount(LocalVaultWorkspaceView, options(api));
    await flushPromises();
    expect(wrapper.get('[data-testid="knowledge-scan-incomplete"]').text()).toContain(
      '3 notes could not be read',
    );
    wrapper.unmount();
  });
  it('does not let a delayed first note navigation consume a newer link', async () => {
    route.query = { note: 'first' };
    let finish!: (value: unknown) => void;
    const api = service();
    api.scanLocalVault.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }) as never,
    );
    const wrapper = mount(LocalVaultWorkspaceView, options(api));
    await flushPromises();
    route.query = { note: 'document-1' };
    await flushPromises();
    finish(
      ok({ binding, notes: [{ ...note, knowledgeDocumentId: 'first', relativePath: 'first.md' }] }),
    );
    await flushPromises();
    expect(api.openLocalVaultInObsidian).toHaveBeenCalledTimes(1);
    expect(api.openLocalVaultInObsidian).toHaveBeenCalledWith({ relativePath: 'notes/saved.md' });
    wrapper.unmount();
  });
});

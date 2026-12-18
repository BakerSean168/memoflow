import { defineComponent, h, ref } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';
import { createI18n } from 'vue-i18n';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ok, fail } from '@memoflow/transport-contracts/result';
import type { LocalVaultGitChanges } from '@memoflow/repository-contracts';
import {
  createTestServerStateRuntime,
  SERVER_STATE_IDENTITY_SCOPE_KEY,
  SERVER_STATE_RUNTIME_KEY,
} from '@repository-ui-test-host/platform/server-state';
import repository from '@repository-ui-test-host/locales/en-US/repository';
import { DESKTOP_BRIDGE_KEY, REPOSITORY_SERVICE_KEY } from '@repository-ui-test-host/di/keys';
import { REPOSITORY_UI_HOST_KEY } from '../repository-ui-host';
import { createRepositoryUiHost } from '@repository-ui-test-host/di/repository-ui-host';
import { createStoryVaultSnapshot } from '../story-fixtures';
import { useKnowledgeChangeCount } from '../composables/useKnowledgeChangeCount';
import {
  readKnowledgeGitChanges,
  peekKnowledgeGitChanges,
} from '../composables/knowledgeGitChangesCache';
import VaultWorkspaceChanges from './VaultWorkspaceChanges.vue';

const repositoryHost = createRepositoryUiHost();
const binding = createStoryVaultSnapshot();
const snapshot = (changes: LocalVaultGitChanges['changes'] = []): LocalVaultGitChanges => ({
  bindingId: binding.binding.id,
  state: 'ready',
  observedAt: Date.now(),
  changes,
});
let runtime: ReturnType<typeof createTestServerStateRuntime>;
const i18n = createI18n({
  legacy: false,
  locale: 'en-US',
  messages: { 'en-US': { repository, common: { retry: 'Retry' } } },
});

beforeEach(() => {
  runtime = createTestServerStateRuntime();
});
afterEach(() => {
  runtime.dispose();
  vi.useRealTimers();
});

describe('Knowledge capsule Git observation', () => {
  it('shares an in-flight badge read and renders Git changes without scanning the note collection', async () => {
    const identity = ref('profile-a');
    const receipt = snapshot([
      { relativePath: 'notes/new.md', status: 'added' },
      { relativePath: 'notes/old.md', status: 'deleted' },
    ]);
    const api = {
      getLocalVaultBinding: vi.fn(async () => ok(binding)),
      getLocalVaultGitChanges: vi.fn(async () => ok(receipt)),
      listKnowledgeNotes: vi.fn(async () => {
        throw new Error('must not scan collection');
      }),
      openLocalVaultInObsidian: vi.fn(async () => ok(undefined)),
    };
    const Badge = defineComponent({
      setup() {
        const { count } = useKnowledgeChangeCount();
        return () => h('output', count.value);
      },
    });
    const wrapper = mount(
      defineComponent({ render: () => h('div', [h(Badge), h(VaultWorkspaceChanges)]) }),
      {
        global: {
          plugins: [i18n],
          provide: {
            [REPOSITORY_UI_HOST_KEY as symbol]: repositoryHost,
            [DESKTOP_BRIDGE_KEY as symbol]: {},
            [REPOSITORY_SERVICE_KEY as symbol]: api,
            [SERVER_STATE_IDENTITY_SCOPE_KEY as symbol]: () => identity.value,
            [SERVER_STATE_RUNTIME_KEY as symbol]: runtime,
          },
        },
      },
    );
    try {
      await flushPromises();
      expect(api.getLocalVaultGitChanges).toHaveBeenCalledTimes(1);
      expect(api.listKnowledgeNotes).not.toHaveBeenCalled();
      expect(wrapper.get('output').text()).toBe('2');
      expect(wrapper.text()).toContain('new');
      expect(wrapper.text()).toContain('old');
      expect(wrapper.get('[data-testid="vault-change-status-deleted"]').exists()).toBe(true);
      const buttons = wrapper.findAll('li button');
      expect(buttons[1]?.attributes('disabled')).toBeDefined();
      api.getLocalVaultGitChanges.mockResolvedValueOnce(
        ok(snapshot([{ relativePath: 'other.md', status: 'modified' }])),
      );
      identity.value = 'profile-b';
      await flushPromises();
      expect(wrapper.text()).not.toContain('old');
      expect(wrapper.text()).toContain('other');
      expect(wrapper.get('output').text()).toBe('1');
    } finally {
      wrapper.unmount();
    }
  });

  it('deduplicates fresh reads, separates bindings and identities, and clears data on teardown', async () => {
    let scope = 'profile-a';
    const service = { getLocalVaultGitChanges: vi.fn(async () => ok(snapshot())) };
    const input = {
      queryClient: runtime.queryClient,
      service,
      identityScope: scope,
      resolveIdentityScope: () => scope,
      bindingId: binding.binding.id,
      recentKnowledgeQueryKeys: repositoryHost.recentKnowledgeQueryKeys,
    };
    await Promise.all([readKnowledgeGitChanges(input), readKnowledgeGitChanges(input)]);
    expect(service.getLocalVaultGitChanges).toHaveBeenCalledTimes(1);
    await readKnowledgeGitChanges(input);
    expect(service.getLocalVaultGitChanges).toHaveBeenCalledTimes(1);
    await readKnowledgeGitChanges({ ...input, force: true });
    expect(service.getLocalVaultGitChanges).toHaveBeenCalledTimes(2);
    const otherBinding = 'another-binding' as LocalVaultGitChanges['bindingId'];
    await expect(readKnowledgeGitChanges({ ...input, bindingId: otherBinding })).rejects.toThrow(
      'Vault binding changed',
    );
    expect(peekKnowledgeGitChanges({ ...input, bindingId: otherBinding })).toBeUndefined();
    scope = 'profile-b';
    expect(peekKnowledgeGitChanges(input)).toBeUndefined();
    await expect(readKnowledgeGitChanges(input)).rejects.toThrow('Vault identity changed');
    const other = { ...input, identityScope: scope };
    expect(peekKnowledgeGitChanges(other)).toBeUndefined();
    await readKnowledgeGitChanges(other);
    expect(service.getLocalVaultGitChanges).toHaveBeenCalledTimes(4);
    runtime.clearIdentity(scope);
    expect(peekKnowledgeGitChanges(other)).toBeUndefined();
  });

  it('does not admit a late response from a former Profile into the shared cache', async () => {
    let scope = 'profile-a';
    let release!: () => void;
    const service = {
      getLocalVaultGitChanges: vi.fn(
        () =>
          new Promise<ReturnType<typeof ok<LocalVaultGitChanges>>>((resolve) => {
            release = () => resolve(ok(snapshot()));
          }),
      ),
    };
    const input = {
      queryClient: runtime.queryClient,
      service,
      identityScope: scope,
      resolveIdentityScope: () => scope,
      bindingId: binding.binding.id,
      recentKnowledgeQueryKeys: repositoryHost.recentKnowledgeQueryKeys,
    };
    const pending = readKnowledgeGitChanges(input);
    scope = 'profile-b';
    release();
    await expect(pending).rejects.toThrow('Vault identity changed');
    scope = 'profile-a';
    expect(peekKnowledgeGitChanges(input)).toBeUndefined();
  });

  it('retains the last same-binding observation when a refresh fails', async () => {
    const service = {
      getLocalVaultGitChanges: vi
        .fn()
        .mockResolvedValueOnce(ok(snapshot()))
        .mockResolvedValueOnce(fail({ code: 'INTERNAL_ERROR', message: 'unavailable' })),
    };
    const input = {
      queryClient: runtime.queryClient,
      service,
      identityScope: 'profile-a',
      resolveIdentityScope: () => 'profile-a',
      bindingId: binding.binding.id,
      recentKnowledgeQueryKeys: repositoryHost.recentKnowledgeQueryKeys,
    };
    await readKnowledgeGitChanges(input);
    await expect(readKnowledgeGitChanges({ ...input, force: true })).rejects.toBeDefined();
    expect(peekKnowledgeGitChanges(input)).toMatchObject({ bindingId: binding.binding.id });
  });
});

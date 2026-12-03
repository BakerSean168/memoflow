import type { Meta, StoryObj } from '@storybook/vue3-vite';
import { provide, ref, onMounted } from 'vue';
import { ok, fail } from '@memoflow/transport-contracts/result';
import { repositoryUiHost } from '../repository-ui-host';
import { createStoryVaultSnapshot } from '../story-fixtures';
import VaultWorkspaceChanges from './VaultWorkspaceChanges.vue';
type Mode =
  | 'Regular'
  | 'Empty'
  | 'Loading'
  | 'ErrorRetry'
  | 'CachedRefreshError'
  | 'Unbound'
  | 'UnavailableBinding'
  | 'NotGit'
  | 'WebUnsupported'
  | 'DuplicateNamesAndDeletedDisabled'
  | 'ManyRows'
  | 'IncompleteCollection'
  | 'OpenObsidianFailure';
function story(mode: Mode): StoryObj {
  return {
    render: () => ({
      components: { VaultWorkspaceChanges },
      setup() {
        const panel = ref<{ refresh(): Promise<void> }>();
        let reads = 0;
        onMounted(async () => {
          if (mode === 'CachedRefreshError') {
            await new Promise((resolve) => setTimeout(resolve, 100));
            await panel.value?.refresh();
          }
        });
        const binding = createStoryVaultSnapshot(
          mode === 'UnavailableBinding' ? 'Missing' : 'Available',
        );
        const statuses = ['added', 'modified', 'deleted', 'renamed', 'conflicted'] as const;
        const changes = Array.from(
          { length: mode === 'Empty' ? 0 : mode === 'ManyRows' ? 50 : 5 },
          (_, i) => ({
            relativePath:
              mode === 'DuplicateNamesAndDeletedDisabled'
                ? 'Folder' + i + '/同名.md'
                : 'Folder/笔记' + i + '.md',
            status: statuses[i % 5],
          }),
        );
        if (mode !== 'WebUnsupported') provide(repositoryUiHost.DESKTOP_BRIDGE_KEY, {} as never);
        provide(repositoryUiHost.REPOSITORY_SERVICE_KEY, {
          getLocalVaultBinding: async () =>
            mode === 'Loading'
              ? new Promise(() => {})
              : mode === 'ErrorRetry' || (mode === 'CachedRefreshError' && reads++ > 0)
                ? fail({ code: 'INTERNAL_ERROR', message: 'unavailable' })
                : ok(mode === 'Unbound' ? null : binding),
          listKnowledgeNotes: async () =>
            ok({
              items: changes
                .filter((c) => c.status !== 'deleted')
                .map((c, i) => ({
                  ...c,
                  title: c.relativePath,
                  documentId: null,
                  updatedAt: 100 - i,
                  bindingId: binding.binding.id,
                  knowledgeSpaceId: binding.binding.knowledgeSpaceId,
                  sourceKind: 'LocalVault',
                  contentHash: 'fixture',
                })),
              complete: mode !== 'IncompleteCollection',
            }),
          getLocalVaultGitChanges: async () =>
            ok({
              bindingId: binding.binding.id,
              state: mode === 'NotGit' ? 'not-repository' : 'ready',
              changes,
              observedAt: Date.now(),
            }),
          openLocalVaultInObsidian: async () =>
            mode === 'OpenObsidianFailure'
              ? fail({ code: 'INTERNAL_ERROR', message: 'failed' })
              : ok(undefined),
        } as never);
        return { panel };
      },
      template:
        '<div class="w-[448px] max-h-[528px] flex flex-col p-4"><VaultWorkspaceChanges ref="panel" /></div>',
    }),
  };
}
export default {
  title: 'Knowledge/VaultWorkspaceChanges',
  component: VaultWorkspaceChanges,
} satisfies Meta<typeof VaultWorkspaceChanges>;
export const Regular = story('Regular');
export const Empty = story('Empty');
export const Loading = story('Loading');
export const ErrorRetry = story('ErrorRetry');
export const CachedRefreshError = story('CachedRefreshError');
export const Unbound = story('Unbound');
export const UnavailableBinding = story('UnavailableBinding');
export const NotGit = story('NotGit');
export const WebUnsupported = story('WebUnsupported');
export const DuplicateNamesAndDeletedDisabled = story('DuplicateNamesAndDeletedDisabled');
export const ManyRows = story('ManyRows');
export const IncompleteCollection = story('IncompleteCollection');
export const OpenObsidianFailure = story('OpenObsidianFailure');

import { inject, onMounted, onScopeDispose, ref, watch } from 'vue';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import { useRepositoryUiHost } from '../repository-ui-host';
import { readKnowledgeGitChanges } from './knowledgeGitChangesCache';

/**
 * Shell capsule badge count for pending knowledge workspace changes.
 *
 * Reads the same `getLocalVaultGitChanges` owner response the Knowledge panel
 * renders, so the badge and panel share one count. Desktop-only: the Web host
 * has no Vault bridge and shows no badge.
 */
export function useKnowledgeChangeCount() {
  const repositoryHost = useRepositoryUiHost();
  const desktop = inject(repositoryHost.DESKTOP_BRIDGE_KEY, undefined);
  const service = repositoryHost.useStrictInject(
    repositoryHost.REPOSITORY_SERVICE_KEY,
    'RepositoryService',
  );
  const identity = inject(repositoryHost.SERVER_STATE_IDENTITY_SCOPE_KEY, () => '');
  const runtime = inject(repositoryHost.SERVER_STATE_RUNTIME_KEY, undefined);
  const count = ref(0);
  let epoch = 0;

  async function load(): Promise<void> {
    if (!desktop) {
      count.value = 0;
      return;
    }
    const current = ++epoch;
    const scope = identity();
    try {
      const binding = unwrapOrThrowError(await service.getLocalVaultBinding());
      if (current !== epoch || identity() !== scope) return;
      if (!binding || binding.health.state !== 'Available') {
        count.value = 0;
        return;
      }
      const changes = await readKnowledgeGitChanges({
        queryClient: runtime?.queryClient,
        service,
        identityScope: scope,
        resolveIdentityScope: identity,
        bindingId: binding.binding.id,
        recentKnowledgeQueryKeys: repositoryHost.recentKnowledgeQueryKeys,
        force: true,
      });
      if (current !== epoch || identity() !== scope) return;
      count.value = changes.state === 'ready' ? changes.changes.length : 0;
    } catch {
      if (current === epoch) count.value = 0;
    }
  }

  onMounted(() => void load());
  watch(
    identity,
    () => {
      count.value = 0;
      void load();
    },
    { flush: 'sync' },
  );

  const tick = setInterval(() => void load(), 60_000);
  onScopeDispose(() => {
    epoch += 1;
    clearInterval(tick);
  });

  return { count, load };
}

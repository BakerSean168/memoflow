import { inject, onMounted, onScopeDispose, ref, watch } from 'vue';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import { repositoryUiHost } from '../repository-ui-host';

/**
 * Shell capsule badge count for pending knowledge workspace changes.
 *
 * Reads the same `getLocalVaultGitChanges` owner response the Knowledge panel
 * renders, so the badge and panel share one count. Desktop-only: the Web host
 * has no Vault bridge and shows no badge.
 */
export function useKnowledgeChangeCount() {
  const desktop = inject(repositoryUiHost.DESKTOP_BRIDGE_KEY, undefined);
  const service = repositoryUiHost.useStrictInject(
    repositoryUiHost.REPOSITORY_SERVICE_KEY,
    'RepositoryService',
  );
  const identity = inject(repositoryUiHost.SERVER_STATE_IDENTITY_SCOPE_KEY, () => '');
  const count = ref(0);
  let epoch = 0;

  async function load(): Promise<void> {
    if (!desktop) {
      count.value = 0;
      return;
    }
    const current = ++epoch;
    try {
      const changes = unwrapOrThrowError(await service.getLocalVaultGitChanges());
      if (current !== epoch) return;
      count.value = changes.state === 'ready' ? changes.changes.length : 0;
    } catch {
      if (current === epoch) count.value = 0;
    }
  }

  onMounted(() => void load());
  watch(identity, () => void load());

  const tick = setInterval(() => void load(), 60_000);
  onScopeDispose(() => {
    epoch += 1;
    clearInterval(tick);
  });

  return { count, load };
}

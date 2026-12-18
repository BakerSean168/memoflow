import type { QueryClient } from '@tanstack/vue-query';
import type { LocalVaultGitChanges } from '@memoflow/repository-contracts';
import type { RepositoryClientPort } from '@memoflow/repository-client';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import type { RepositoryUiHost } from '../repository-ui-host';

const CACHE_TTL_MS = 5_000;

type ReadInput = {
  queryClient?: QueryClient;
  service: Pick<RepositoryClientPort, 'getLocalVaultGitChanges'>;
  identityScope: string;
  resolveIdentityScope: () => string;
  bindingId: string;
  recentKnowledgeQueryKeys: RepositoryUiHost['recentKnowledgeQueryKeys'];
  force?: boolean;
};

// Use the renderer's existing identity-scoped Knowledge cache family so
// Profile teardown and invalidation remove these observations as well.
function queryKey(input: ReadInput) {
  return [
    ...input.recentKnowledgeQueryKeys.all,
    input.identityScope,
    'vault-git-changes',
    input.bindingId,
  ] as const;
}

export function peekKnowledgeGitChanges(input: ReadInput): LocalVaultGitChanges | undefined {
  if (!input.identityScope || input.resolveIdentityScope() !== input.identityScope) return;
  return input.queryClient?.getQueryData<LocalVaultGitChanges>(queryKey(input));
}

export async function readKnowledgeGitChanges(input: ReadInput): Promise<LocalVaultGitChanges> {
  const assertIdentity = () => {
    if (input.resolveIdentityScope() !== input.identityScope)
      throw new Error('Vault identity changed');
  };
  const read = async () => {
    assertIdentity();
    const changes = unwrapOrThrowError(await input.service.getLocalVaultGitChanges());
    assertIdentity();
    if (changes.bindingId !== input.bindingId) throw new Error('Vault binding changed');
    return changes;
  };
  assertIdentity();
  // An unauthenticated/isolated component must never share a cached owner response.
  if (!input.queryClient || !input.identityScope) return read();
  const result = await input.queryClient.fetchQuery({
    queryKey: queryKey(input),
    staleTime: input.force ? 0 : CACHE_TTL_MS,
    queryFn: read,
  });
  assertIdentity();
  if (result.bindingId !== input.bindingId) throw new Error('Vault binding changed');
  return result;
}

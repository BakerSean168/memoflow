import fs from 'node:fs';
import type {
  LocalVaultBindingClientDTO,
  LocalVaultBindingSnapshotDTO,
  LocalVaultHealthDTO,
} from '@memoflow/repository-contracts';
import { LocalVaultRuntimeError } from './local-vault-error';
import { isMissing } from './vault-fs-guards';
import type { VaultReadScope } from './local-vault-runtime-model';

export async function observeHealth(
  binding: LocalVaultBindingClientDTO,
  now: () => number,
): Promise<LocalVaultHealthDTO> {
  let state: LocalVaultHealthDTO['state'] = 'Available';
  let detail: string | null = null;
  try {
    const stat = await fs.promises.stat(binding.rootPath);
    if (!stat.isDirectory()) {
      state = 'Unreadable';
      detail = 'Selected Vault root is not a directory';
    } else {
      await fs.promises.access(binding.rootPath, fs.constants.R_OK);
    }
  } catch (error) {
    state = isMissing(error) ? 'Missing' : 'Unreadable';
    detail =
      state === 'Missing'
        ? 'Selected Vault root is missing'
        : 'Selected Vault root is unreadable';
  }
  return {
    bindingId: binding.id,
    state,
    observedAt: now(),
    detail,
  };
}

/** Captures the active binding root as a read scope, or null when nothing is bound. */
export async function captureOptionalScope(
  generation: number,
  getBinding: () => Promise<LocalVaultBindingSnapshotDTO | null>,
  assertScope: (scope: VaultReadScope) => void,
): Promise<VaultReadScope | null> {
  const snapshot = await getBinding();
  if (!snapshot) return null;
  if (snapshot.health.state !== 'Available') {
    throw new LocalVaultRuntimeError(
      'NOT_FOUND',
      `Local Vault is ${snapshot.health.state.toLowerCase()}`,
    );
  }
  const binding = snapshot.binding;
  const root = await fs.promises.realpath(binding.rootPath);
  const scope = { binding, root, generation };
  assertScope(scope);
  return scope;
}

export async function captureScope(
  captureOptional: () => Promise<VaultReadScope | null>,
  assertScope: (scope: VaultReadScope) => void,
  signal?: AbortSignal,
): Promise<VaultReadScope> {
  const scope = await captureOptional();
  if (!scope) throw new LocalVaultRuntimeError('NOT_FOUND', 'No local Vault is selected');
  scope.signal = signal;
  assertScope(scope);
  return scope;
}

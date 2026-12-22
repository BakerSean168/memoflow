import fs from 'node:fs';
import path from 'node:path';
import { LocalVaultRuntimeError } from './local-vault-error';
import { isMissing } from './vault-fs-guards';
import { assertContained, normalizeReadableMarkdownPath } from './local-vault-runtime-policy';
import type { VaultReadScope } from './local-vault-runtime-model';

export async function resolveExistingNotePath(
  scope: VaultReadScope,
  relativePathValue: string,
  assertScope: (scope: VaultReadScope) => void,
): Promise<string> {
  const relativePath = normalizeReadableMarkdownPath(relativePathValue);
  const root = scope.root;
  const candidate = path.resolve(root, relativePath);
  assertContained(root, candidate);
  let canonicalPath: string;
  try {
    canonicalPath = await fs.promises.realpath(candidate);
  } catch (error) {
    if (isMissing(error)) {
      throw new LocalVaultRuntimeError('NOT_FOUND', 'Vault note was not found');
    }
    throw error;
  }
  assertScope(scope);
  assertContained(root, canonicalPath);
  // Direct reads must not alias a different (possibly excluded) note inside the Vault.
  if (path.relative(candidate, canonicalPath) !== '') {
    throw new LocalVaultRuntimeError('FORBIDDEN', 'Vault note path resolves through a link');
  }
  return canonicalPath;
}

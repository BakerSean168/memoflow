import path from 'node:path';
import {
  KNOWLEDGE_BUILTIN_EXCLUDED_DIRECTORY_NAMES,
  type KnowledgeNoteCollectionSettings,
  type KnowledgeNoteCollectionSettingsInput,
} from '@memoflow/repository-contracts';

/**
 * Single policy for what counts as a Knowledge note in a Local Vault.
 *
 * Both the runtime scan and the Git change projection use these helpers so the
 * extension, included-folder and built-in excluded-directory rules can never
 * drift. The excluded names live in `repository-contracts` so the UI applies
 * the same list.
 */

/** Never configurable: the enumeration layer skips these directories. */
export const HARD_EXCLUDED_DIRECTORY_NAMES = KNOWLEDGE_BUILTIN_EXCLUDED_DIRECTORY_NAMES;

export const DEFAULT_EXCLUDED_DIRECTORY_NAMES = HARD_EXCLUDED_DIRECTORY_NAMES;

export const KNOWLEDGE_NOTE_EXTENSION = '.md';

/** Included-folder marker for "the whole Vault". */
export const ROOT_INCLUDED_FOLDER = '.';

export const DEFAULT_KNOWLEDGE_NOTE_COLLECTION_SETTINGS: KnowledgeNoteCollectionSettings = {
  version: 1,
  includedFolders: [ROOT_INCLUDED_FOLDER],
  excludedDirectoryNames: [...DEFAULT_EXCLUDED_DIRECTORY_NAMES],
};

export class KnowledgeNoteCollectionPolicyError extends Error {
  constructor(
    readonly code: 'VALIDATION_ERROR' | 'FORBIDDEN',
    message: string,
  ) {
    super(message);
    this.name = 'KnowledgeNoteCollectionPolicyError';
  }
}

const hardExcluded = new Set<string>(HARD_EXCLUDED_DIRECTORY_NAMES);

/** Normalize a Vault-relative folder list entry; `''`, `'.'` and `'./'` all mean the root. */
export function normalizeIncludedFolder(value: string): string {
  const normalized = value
    .replace(/\\/g, '/')
    .trim()
    .replace(/^\.\/+/, '')
    .replace(/\/+$/, '');
  if (!normalized || normalized === ROOT_INCLUDED_FOLDER) return ROOT_INCLUDED_FOLDER;
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new KnowledgeNoteCollectionPolicyError(
      'VALIDATION_ERROR',
      'Included folders must be relative to the Vault root',
    );
  }
  const segments = normalized.split('/');
  if (
    segments.some(
      (segment) =>
        !segment || segment === '.' || segment === '..' || /[\u0000<>:"|?*]/.test(segment),
    )
  ) {
    throw new KnowledgeNoteCollectionPolicyError('VALIDATION_ERROR', 'Included folder is invalid');
  }
  return segments.join('/');
}

/**
 * Normalize user settings: dedupe folders and always apply the built-in
 * excluded directory names. Extra excluded names sent by older clients are
 * ignored — directory exclusion is system policy, not user configuration.
 */
export function normalizeCollectionSettings(
  input: KnowledgeNoteCollectionSettingsInput,
): KnowledgeNoteCollectionSettings {
  const includedFolders = [...new Set(input.includedFolders.map(normalizeIncludedFolder))];
  if (!includedFolders.length) {
    throw new KnowledgeNoteCollectionPolicyError(
      'VALIDATION_ERROR',
      'At least one included folder is required',
    );
  }
  return {
    version: 1,
    includedFolders: includedFolders.sort((left, right) =>
      left === ROOT_INCLUDED_FOLDER
        ? -1
        : right === ROOT_INCLUDED_FOLDER
          ? 1
          : left.localeCompare(right),
    ),
    excludedDirectoryNames: [...HARD_EXCLUDED_DIRECTORY_NAMES],
  };
}

export function isHardExcludedDirectoryName(name: string): boolean {
  return hardExcluded.has(name);
}

export function isExcludedDirectoryName(name: string, excluded: readonly string[]): boolean {
  return hardExcluded.has(name) || excluded.includes(name);
}

export function isKnowledgeNoteFileName(name: string): boolean {
  return /\.md$/i.test(name);
}

/** True when any directory segment of `relativePath` is excluded. */
export function isRelativePathExcluded(relativePath: string, excluded: readonly string[]): boolean {
  const segments = relativePath.replace(/\\/g, '/').split('/');
  return segments.slice(0, -1).some((segment) => isExcludedDirectoryName(segment, excluded));
}

/** True when `relativePath` sits under one of the included folders. */
export function isRelativePathIncluded(
  relativePath: string,
  includedFolders: readonly string[],
): boolean {
  const portable = relativePath.replace(/\\/g, '/');
  return includedFolders.some((folder) => {
    if (folder === ROOT_INCLUDED_FOLDER) return true;
    return portable === folder || portable.startsWith(`${folder}/`);
  });
}

/**
 * True when a directory may contain included notes: it is inside an included
 * folder or is an ancestor of one.
 */
export function shouldDescendIntoFolder(
  relativeFolder: string,
  includedFolders: readonly string[],
): boolean {
  const portable = relativeFolder.replace(/\\/g, '/');
  if (!portable) return true;
  return includedFolders.some((folder) => {
    if (folder === ROOT_INCLUDED_FOLDER) return true;
    return (
      portable === folder || portable.startsWith(`${folder}/`) || folder.startsWith(`${portable}/`)
    );
  });
}

/** Normalize and validate a note path relative to the Vault root. */
export function normalizeVaultNoteRelativePath(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/').trim().replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new KnowledgeNoteCollectionPolicyError(
      'VALIDATION_ERROR',
      'Vault note path must be relative',
    );
  }
  const segments = normalized.split('/');
  if (
    segments.some(
      (segment) =>
        !segment || segment === '.' || segment === '..' || /[\u0000<>:"|?*]/.test(segment),
    )
  ) {
    throw new KnowledgeNoteCollectionPolicyError('VALIDATION_ERROR', 'Vault note path is invalid');
  }
  if (!isKnowledgeNoteFileName(normalized)) {
    throw new KnowledgeNoteCollectionPolicyError(
      'VALIDATION_ERROR',
      'Vault notes must use the .md extension',
    );
  }
  return segments.join('/');
}

/**
 * Normalize a note path that already exists on disk and is being read.
 *
 * Obsidian vaults legitimately contain `?`, `:`, `|`, `"`, `<`, `>`, `*` in
 * note filenames on macOS and Linux. Those characters cannot escape the Vault
 * and cannot exist on Windows, so rejecting them here only made readable notes
 * silently disappear from the collection. Traversal, absolute paths and
 * control characters remain rejected.
 */
export function normalizeReadableVaultNoteRelativePath(relativePath: string): string {
  const normalized = relativePath.replace(/\\/g, '/').trim().replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new KnowledgeNoteCollectionPolicyError(
      'VALIDATION_ERROR',
      'Vault note path must be relative',
    );
  }
  const segments = normalized.split('/');
  if (
    segments.some(
      (segment) =>
        !segment || segment === '.' || segment === '..' || /[\u0000-\u001f]/.test(segment),
    )
  ) {
    throw new KnowledgeNoteCollectionPolicyError('VALIDATION_ERROR', 'Vault note path is invalid');
  }
  if (!isKnowledgeNoteFileName(normalized)) {
    throw new KnowledgeNoteCollectionPolicyError(
      'VALIDATION_ERROR',
      'Vault notes must use the .md extension',
    );
  }
  return segments.join('/');
}

/** Reject a resolved path that escapes the Vault root. */
export function assertPathInsideVault(root: string, candidate: string): void {
  const relative = path.relative(root, candidate);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new KnowledgeNoteCollectionPolicyError('FORBIDDEN', 'Path escapes the selected Vault');
  }
}

/** Resolve a note path inside the Vault, refusing traversal and absolute input. */
export function resolveVaultNotePath(
  root: string,
  relativePath: string,
): {
  relativePath: string;
  absolutePath: string;
} {
  const normalized = normalizeVaultNoteRelativePath(relativePath);
  const absolutePath = path.resolve(root, normalized);
  assertPathInsideVault(root, absolutePath);
  return { relativePath: normalized, absolutePath };
}

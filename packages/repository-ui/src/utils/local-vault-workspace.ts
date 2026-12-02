import {
  isKnowledgePathBuiltinExcluded,
  type LocalVaultGitChange,
} from '@memoflow/repository-contracts';
import type { KnowledgeBusinessLink } from '../repository-ui-host';

export interface VaultWorkspaceRow {
  relativePath: string;
  title: string;
  documentId?: string | null;
  links: KnowledgeBusinessLink[];
  change?: LocalVaultGitChange;
}

/** Row label for a note: the file name Obsidian shows, without the `.md` suffix. */
export function noteFileName(relativePath: string): string {
  return (relativePath.split('/').pop() ?? relativePath).replace(/\.md$/i, '');
}

/** Every ancestor folder path the tree needs so each folder row can start collapsed. */
export function vaultFolderPaths(rows: ReadonlyArray<{ relativePath: string }>): string[] {
  const paths = new Set<string>();
  for (const row of rows) {
    const parts = row.relativePath.split('/');
    for (let depth = 0; depth < parts.length - 1; depth++)
      paths.add(parts.slice(0, depth + 1).join('/'));
  }
  return [...paths];
}

/** Union by current path; stable document IDs keep business links intact across renames. */
export function buildVaultWorkspaceRows(
  notes: Array<{ relativePath: string; title: string; knowledgeDocumentId: string | null }>,
  changes: LocalVaultGitChange[],
  links: KnowledgeBusinessLink[],
): VaultWorkspaceRow[] {
  const byDocument = new Map<string, KnowledgeBusinessLink[]>();
  for (const link of links)
    byDocument.set(link.documentId, [...(byDocument.get(link.documentId) ?? []), link]);
  const byPath = new Map(changes.map((change) => [change.relativePath, change]));
  const rows = new Map<string, VaultWorkspaceRow>();
  for (const note of notes) {
    // The runtime already skips these while enumerating; a stale projection must
    // never surface them in the tree either.
    if (isKnowledgePathBuiltinExcluded(note.relativePath)) continue;
    const noteLinks = note.knowledgeDocumentId
      ? (byDocument.get(note.knowledgeDocumentId) ?? [])
      : [];
    const change = byPath.get(note.relativePath);
    rows.set(note.relativePath, {
      relativePath: note.relativePath,
      title: note.title,
      documentId: note.knowledgeDocumentId,
      links: noteLinks,
      change,
    });
  }
  for (const change of changes) {
    if (change.status === 'deleted' && !rows.has(change.relativePath)) {
      if (isKnowledgePathBuiltinExcluded(change.relativePath)) continue;
      rows.set(change.relativePath, {
        relativePath: change.relativePath,
        title: noteFileName(change.relativePath),
        links: [],
        change,
      });
    }
  }
  return [...rows.values()].sort(
    (a, b) =>
      Number(Boolean(b.change)) - Number(Boolean(a.change)) ||
      a.relativePath.localeCompare(b.relativePath),
  );
}

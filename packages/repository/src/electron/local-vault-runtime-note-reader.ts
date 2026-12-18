import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { serialize } from 'node:v8';
import type { LocalVaultNoteDTO, ReadLocalVaultNoteReq } from '@memoflow/repository-contracts';
import { LocalVaultRuntimeError } from './local-vault-error';
import {
  buildExcerpt,
  extractOutgoingLinks,
  extractTags,
  extractTitle,
  parseVaultMarkdown,
  readStableKnowledgeDocumentId,
} from './local-vault-markdown';
import { MAX_NOTE_BYTES, normalizeReadableMarkdownPath } from './local-vault-runtime-policy';
import type { VaultReadScope } from './local-vault-runtime-model';
import type { LocalVaultNoteCache } from './local-vault-runtime-note-cache';
import { resolveExistingNotePath } from './local-vault-runtime-paths';

export async function readNoteInScope(
  scope: VaultReadScope,
  request: ReadLocalVaultNoteReq,
  assertScope: (scope: VaultReadScope) => void,
  noteCache: LocalVaultNoteCache,
): Promise<LocalVaultNoteDTO> {
  assertScope(scope);
  const relativePath = normalizeReadableMarkdownPath(request.relativePath);
  const absolutePath = await resolveExistingNotePath(scope, relativePath, assertScope);
  const stat = await fs.promises.stat(absolutePath);
  assertScope(scope);
  if (!stat.isFile() || stat.size > MAX_NOTE_BYTES) {
    noteCache.forget(relativePath);
    throw new LocalVaultRuntimeError(
      'VALIDATION_ERROR',
      'Vault note is not a readable Markdown file',
    );
  }
  const version = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  const cached = noteCache.get(relativePath);
  if (cached?.absolutePath === absolutePath && cached.version === version) {
    noteCache.touch(relativePath, cached);
    return cached.note;
  }
  noteCache.forget(relativePath);
  const contentMarkdown = await fs.promises.readFile(absolutePath, 'utf8');
  assertScope(scope);
  const { frontmatter, body } = parseVaultMarkdown(contentMarkdown);
  const note: LocalVaultNoteDTO = {
    relativePath,
    knowledgeDocumentId: readStableKnowledgeDocumentId(frontmatter),
    title: extractTitle(relativePath, body, frontmatter),
    excerpt: buildExcerpt(body),
    contentHash: createHash('sha256').update(contentMarkdown).digest('hex'),
    aliases:
      typeof frontmatter.aliases === 'string'
        ? [frontmatter.aliases]
        : Array.isArray(frontmatter.aliases)
          ? frontmatter.aliases.filter((alias): alias is string => typeof alias === 'string')
          : [],
    tags: extractTags(frontmatter),
    outgoingLinks: extractOutgoingLinks(body),
    size: stat.size,
    updatedAt: stat.mtimeMs as LocalVaultNoteDTO['updatedAt'],
    contentMarkdown,
    frontmatter,
  };
  const bytes = serialize(note).byteLength * 2 + absolutePath.length * 2 + 256;
  noteCache.remember(relativePath, absolutePath, version, note, bytes);
  return note;
}

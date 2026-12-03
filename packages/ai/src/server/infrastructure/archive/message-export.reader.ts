import {
  computeArchiveManifest,
  computeThreadManifestEntry,
  type ArchiveLineV1,
  type ArchiveMessageLineV1,
} from '@memoflow/ai-contracts/portable-messages-archive';
import type { AiMessageStore } from './message-store';

import type {
  AiMessageArchiveView,
  AiMessageArchiveReadOptions,
  AiMessageExportReader,
} from '../../application/ports/ai-message-archive.port';
export type {
  AiMessageArchiveView,
  AiMessageArchiveReadOptions,
  AiMessageExportReader,
} from '../../application/ports/ai-message-archive.port';

export function createAiMessageExportReader(store: AiMessageStore): AiMessageExportReader {
  return {
    readArchive: (identityId, options) => readAiMessageArchive(store, identityId, options),
  };
}

/**
 * Service-side export read port.
 *
 * Reads only threads that still own a live conversation shell, projects only
 * the archive columns, orders messages by `createdAt, id`, and numbers ordinal
 * after that order. Digests are computed by the shared canonicalizer.
 */
export async function readAiMessageArchive(
  store: AiMessageStore,
  identityId: string,
  options: AiMessageArchiveReadOptions,
): Promise<AiMessageArchiveView> {
  const liveThreads = await store.listLiveThreads(identityId);
  const resolved = liveThreads.map((thread) => ({
    thread,
    ref: options.resolveExportReference(thread.id),
  }));

  const imported = resolved.filter(({ thread, ref }) => options.isImportedThread(thread.id, ref));
  const readback = options.mode === 'readback' || imported.length > 0;
  if (options.mode === 'readback' && imported.length === 0) {
    throw new Error('No imported conversation reference is bound for message readback');
  }

  const selected = readback ? imported : resolved;
  if (readback) {
    const owned = await store.listOwnedThreadIds(identityId);
    const selectedIds = new Set(selected.map(({ thread }) => thread.id));
    if (owned.length !== selectedIds.size || owned.some((id) => !selectedIds.has(id))) {
      throw new Error('Target thread set does not match the imported conversation set');
    }
  }

  const ordered = [...selected].sort((left, right) => {
    if (left.ref < right.ref) return -1;
    if (left.ref > right.ref) return 1;
    return 0;
  });

  const entries = [];
  const lines: ArchiveLineV1[] = [];
  const threadIds: string[] = [];

  for (const { thread, ref } of ordered) {
    const messages = await store.readThreadMessages(thread.id);
    // Source export carries conversations that have messages; an empty shell is
    // not a transcript fact. Readback keeps imported threads so count/digest
    // mismatches cannot be hidden by skipping them.
    if (!readback && messages.length === 0) continue;

    const messageLines: ArchiveMessageLineV1[] = messages.map((message, ordinal) => ({
      k: 'message',
      v: 1,
      ref,
      ordinal,
      sid: message.id,
      role: message.role,
      type: message.type,
      content: message.content,
      createdAt: message.createdAt.getTime(),
    }));

    lines.push({
      k: 'thread',
      v: 1,
      ref,
      createdAt: thread.createdAt.getTime(),
      updatedAt: thread.updatedAt.getTime(),
    });
    lines.push(...messageLines);
    entries.push(computeThreadManifestEntry(ref, messageLines));
    threadIds.push(thread.id);
  }

  return {
    manifest: computeArchiveManifest(entries),
    lines,
    threadIds,
  };
}

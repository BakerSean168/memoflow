import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createLogger } from '@memoflow/utils/logger';
import { MEMORY_MAX_TEXT_CHARS } from '@memoflow/ai-contracts';
import { publishAtomicFile } from '../../profile/profile-durable-file';
import { TextMemoryError } from './text-memory-errors';
import { TEXT_MEMORY_MAX_FILE_BYTES } from './text-memory-file-snapshot';
import { isWellFormedText, TEXT_MEMORY_ENCODING } from './text-memory-text';

/**
 * Staged plain-text file for the built-in text source (#1668 M14).
 *
 * Ownership split agreed with M17 (#1671): this module owns the file
 * operations — create, publish, discard — while the memory service owns the
 * commit order (publish the file, then persist the binding, and discard only
 * when that binding commit did not happen).
 *
 * Semantics:
 * - `stageTextFile` reserves a destination without touching the disk.
 * - `write` publishes through the shared host `publishAtomicFile` primitive:
 *   temp file in the same directory, fsync, atomic rename, directory sync. The
 *   rename is the commit point, so a directory-sync failure afterwards is only
 *   logged — reporting it would make the caller discard a file the durable
 *   binding already references.
 * - `discard` is idempotent and only removes a file this instance published
 *   while it was still unbound. A published file that was already bound is
 *   never deleted by this module.
 *
 * `write-file-atomic` was evaluated and not adopted: it has no directory fsync
 * and no pre-rename authorization hook, and the only version reachable in this
 * workspace (2.4.3) is a transitive dependency. The host already owns this
 * primitive for Profile state and the binding store.
 */
const logger = createLogger('TextMemoryStagedFile');

export interface StagedTextFileOptions {
  /** Absolute Profile-private directory. Never a user file directory. */
  readonly directory: string;
  readonly text: string;
  /** Caller-provided destination id; a random UUID otherwise. */
  readonly id?: string;
  readonly maxBytes?: number;
  readonly displayName?: string;
}

export interface StagedTextFile {
  /** Opaque host-only destination reference. Never the path or the text. */
  readonly destinationRef: string;
  readonly displayName: string;
  readonly access: 'read_write';
  readonly status: 'ok';
  /** Publish atomically. Call once, before the binding commit. */
  write(): Promise<void>;
  /** Remove this instance's unbound file. Never throws. */
  discard(): Promise<void>;
}

export function stageTextFile(options: StagedTextFileOptions): StagedTextFile {
  if (!path.isAbsolute(options.directory)) throw new TextMemoryError('failed');
  const maxBytes = options.maxBytes ?? TEXT_MEMORY_MAX_FILE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new TextMemoryError('failed');
  if (typeof options.text !== 'string' || !isWellFormedText(options.text)) {
    throw new TextMemoryError('invalid_encoding');
  }
  if (options.text.trim().length === 0 || options.text.length > MEMORY_MAX_TEXT_CHARS) {
    throw new TextMemoryError('failed');
  }
  const content = options.text.endsWith('\n') ? options.text : `${options.text}\n`;
  if (Buffer.byteLength(content, TEXT_MEMORY_ENCODING) > maxBytes) {
    throw new TextMemoryError('too_large', maxBytes);
  }

  const id = options.id ?? randomUUID();
  const filename = path.join(options.directory, `${id}.md`);
  let committed = false;
  let published: Promise<void> | undefined;

  return {
    destinationRef: id,
    displayName: options.displayName ?? 'Plain text',
    access: 'read_write',
    status: 'ok',
    write() {
      published ??= (async () => {
        await publishAtomicFile({
          filename,
          data: content,
          directoryMode: 0o700,
          onSyncError: () => {
            logger.warn('Could not sync the staged text directory after publish');
          },
        });
        committed = true;
      })();
      return published;
    },
    async discard() {
      if (!committed) return;
      committed = false;
      await fs.rm(filename, { force: true }).catch(() => undefined);
    },
  };
}

/** Remove a staged plain-text file by destination id. Used by host cleanup paths. */
export async function removeStagedTextFile(
  directory: string,
  destinationRef: string,
): Promise<void> {
  if (!path.isAbsolute(directory)) throw new TextMemoryError('failed');
  if (!/^[0-9a-f-]{36}$/u.test(destinationRef)) throw new TextMemoryError('failed');
  await fs.rm(path.join(directory, `${destinationRef}.md`), { force: true });
}

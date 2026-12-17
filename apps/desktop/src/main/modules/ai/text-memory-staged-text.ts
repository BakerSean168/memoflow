import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createLogger } from '@memoflow/utils/logger';
import { MEMORY_MAX_TEXT_CHARS } from '@memoflow/ai-contracts';
import { syncProfileDirectory } from '../../profile/profile-durable-file';
import { TextMemoryError } from './text-memory-errors';
import { TEXT_MEMORY_MAX_FILE_BYTES } from './text-memory-file-snapshot';
import { isWellFormedText, TEXT_MEMORY_ENCODING } from './text-memory-text';

/**
 * Staged plain-text file for the built-in text source (#1668 M14).
 *
 * Ownership split agreed with M17 (#1671): this module owns the file
 * operations — create, publish, discard — while the memory service owns the
 * commit order (publish the file, then persist the binding, and only discard
 * when that binding commit did not happen).
 *
 * Semantics:
 * - `stageTextFile` reserves a destination without touching the disk.
 * - `write` publishes the file atomically: temp file in the same directory,
 *   fsync, rename, then directory sync. The rename is the commit point, so a
 *   later directory-sync failure is logged and never reported as a failed
 *   write — otherwise the caller could discard a file that is already bound.
 * - `discard` is idempotent and only removes what this instance staged. A
 *   staged instance that already committed never deletes its published file.
 *
 * This mirrors `memory-binding-store.ts` and `profile-durable-file.ts`: the
 * host already owns atomic temp-file publishing, so no new dependency (for
 * example `write-file-atomic`) is added for the same behavior.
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
  /** Remove everything this instance staged. Never throws. */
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
  const bytes = Buffer.byteLength(content, TEXT_MEMORY_ENCODING);
  if (bytes > maxBytes) throw new TextMemoryError('too_large', maxBytes);

  const id = options.id ?? randomUUID();
  const filename = path.join(options.directory, `${id}.md`);
  const temporary = `${filename}.${randomUUID()}.tmp`;
  let committed = false;
  let published: Promise<void> | undefined;

  async function publish(): Promise<void> {
    await fs.mkdir(options.directory, { recursive: true, mode: 0o700 });
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(content, TEXT_MEMORY_ENCODING);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, filename);
    committed = true;
    try {
      await syncProfileDirectory(options.directory);
    } catch {
      // The rename already published the file; reporting failure now would make
      // the caller discard a file the durable binding is about to reference.
      logger.warn('Could not sync the staged text directory after publish');
    }
  }

  return {
    destinationRef: id,
    displayName: options.displayName ?? 'Plain text',
    access: 'read_write',
    status: 'ok',
    write() {
      published ??= (async () => {
        try {
          await publish();
        } catch (error) {
          await fs.rm(temporary, { force: true }).catch(() => undefined);
          throw error;
        }
      })();
      return published;
    },
    async discard() {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      if (!committed) return;
      // Only a committed file this instance published is ours to remove; callers
      // discard before the binding commit, never after it.
      committed = false;
      await fs.rm(filename, { force: true }).catch(() => undefined);
    },
  };
}

/** Remove a staged plain-text file by destination id. Used by host cleanup paths. */
export async function removeStagedTextFile(directory: string, destinationRef: string): Promise<void> {
  if (!path.isAbsolute(directory)) throw new TextMemoryError('failed');
  if (!/^[0-9a-f-]{36}$/u.test(destinationRef)) throw new TextMemoryError('failed');
  await fs.rm(path.join(directory, `${destinationRef}.md`), { force: true });
}

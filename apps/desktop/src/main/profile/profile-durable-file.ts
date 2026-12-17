import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Atomic host file publishing shared by Profile state, the memory binding store
 * and staged plain-text files (#1668 M14).
 *
 * The host already owns this pattern in three places, so it lives here once:
 * a unique temp file in the target directory, `wx` creation, write + fsync,
 * an optional authorization check immediately before the commit point, an
 * atomic rename, then a directory sync.
 *
 * Failure policy:
 * - Anything before the rename removes the temp file and rethrows; no partial
 *   file and no leftover temp file survive.
 * - After the rename the file is published. A directory-sync failure is
 *   reported through `onSyncError` instead of being thrown, because callers
 *   would otherwise roll back state that is already durable on disk.
 *
 * `write-file-atomic` was evaluated and not adopted: it has no directory fsync,
 * no pre-rename authorization hook, relies on process-exit handlers, and the
 * only available version in this workspace (2.4.3) is a transitive dependency.
 */
export interface PublishAtomicFileOptions {
  /** Absolute target path. */
  readonly filename: string;
  readonly data: string | Buffer;
  /** Create the parent directory with this mode. Omit to require an existing one. */
  readonly directoryMode?: number;
  /** Permission bits for the published file. Defaults to 0o600. */
  readonly fileMode?: number;
  /** Commit-point check: run after fsync, before the rename that publishes the file. */
  readonly beforeRename?: () => void | Promise<void>;
  /** Observe a post-commit directory-sync failure without failing the write. */
  readonly onSyncError?: (error: unknown) => void;
}

export async function publishAtomicFile(options: PublishAtomicFileOptions): Promise<void> {
  const filename = options.filename;
  const directory = path.dirname(filename);
  if (options.directoryMode !== undefined) {
    await fs.mkdir(directory, { recursive: true, mode: options.directoryMode });
  }
  const temporary = `${filename}.${randomUUID()}.tmp`;
  let committed = false;
  try {
    const handle = await fs.open(temporary, 'wx', options.fileMode ?? 0o600);
    try {
      await handle.writeFile(options.data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Commit point: refuse to publish once authorization changed.
    await options.beforeRename?.();
    await fs.rename(temporary, filename);
    committed = true;
  } finally {
    if (!committed) await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
  try {
    await syncProfileDirectory(directory);
  } catch (error) {
    options.onSyncError?.(error);
  }
}

export async function writeProfileDurableFile(
  filename: string,
  data: string | Buffer,
): Promise<void> {
  // Profile state keeps its original contract: a failed directory sync is
  // reported so the caller can surface an incomplete durable write.
  await publishAtomicFile({
    filename,
    data,
    directoryMode: 0o700,
    onSyncError: (error) => {
      throw error;
    },
  });
}

export async function syncProfileDirectory(directory: string): Promise<void> {
  // Windows has no directory fsync through Node; rename is still atomic.
  if (process.platform === 'win32') return;
  const handle = await fs.open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

import { isAbsolute } from 'node:path';
import type { MemoryCapabilities } from '@memoflow/ai-contracts';
import { TextMemoryError, toMemoryFailure } from './text-memory-errors';
import {
  TEXT_MEMORY_APPEND_FLAGS,
  TEXT_MEMORY_MAX_FILE_BYTES,
  defaultTextMemoryFileSystem,
  filePreviewKind,
  inspectFile,
  isSupportedTextMemoryPath,
  matchesSnapshotIdentity,
  modeIsWritable,
  pathLockKey,
  withPathLock,
  type FileSnapshot,
  type TextMemoryFileHandle,
  type TextMemoryFileSystem,
} from './text-memory-file-snapshot';
import { selectPreviewItem, selectPreviewItems, previewChunks } from './text-memory-preview';
import { appendPayload, TEXT_MEMORY_ENCODING } from './text-memory-text';
import {
  exposeProvider,
  validConfirmedText,
  type MemoryProviderCore,
  type TextMemoryProvider,
  type TextMemoryReadResult,
} from './text-memory-port';

/**
 * Single-file memory provider for TXT/Markdown (#1643 M06, split in #1668 M14).
 *
 * Reads take a fresh snapshot on every call, so external edits surface as a new
 * revision and stale confirmations fail as `conflict`. Confirmed writes append
 * in place: the original bytes, BOM, newline style, frontmatter and untouched
 * content stay exactly as the user left them. Nothing is rewritten or replaced.
 */
export interface TextMemoryFileProviderOptions {
  /** Must be an absolute host-resolved path from the picker or protected host binding store. */
  readonly path: string;
  /** Pinned file identity from an authorized selection; a replacement fails closed. */
  readonly identityKey?: string;
  readonly readOnly?: boolean;
  readonly maxBytes?: number;
  /** Test seam; production uses Node's filesystem. */
  readonly fileSystem?: TextMemoryFileSystem;
}

/** Create a single-file MemoryProviderPort. Read-only selections omit `remember`. */
export function createTextMemoryFileProvider(
  options: TextMemoryFileProviderOptions,
): TextMemoryProvider {
  if (!isAbsolute(options.path) || !isSupportedTextMemoryPath(options.path)) {
    throw new TextMemoryError(isAbsolute(options.path) ? 'unsupported_type' : 'selection_invalid');
  }
  const maxBytes = options.maxBytes ?? TEXT_MEMORY_MAX_FILE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new TextMemoryError('failed');
  }
  const core = new TextMemoryFileProviderCore({
    path: options.path,
    readOnly: options.readOnly === true,
    maxBytes,
    fs: options.fileSystem ?? defaultTextMemoryFileSystem(),
    identityKey: options.identityKey,
  });
  return exposeProvider(core, options.readOnly === true);
}

class TextMemoryFileProviderCore implements MemoryProviderCore {
  private readonly path: string;
  private readonly readOnly: boolean;
  private readonly lockKey: string;
  private readonly maxBytes: number;
  private readonly fs: TextMemoryFileSystem;
  private readonly identityKey: string | undefined;
  private closing?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(input: {
    path: string;
    readOnly: boolean;
    maxBytes: number;
    fs: TextMemoryFileSystem;
    identityKey?: string;
  }) {
    this.path = input.path;
    this.readOnly = input.readOnly;
    this.maxBytes = input.maxBytes;
    this.fs = input.fs;
    this.identityKey = input.identityKey;
    this.lockKey = pathLockKey(input.path);
  }

  private inspect(signal: AbortSignal): Promise<FileSnapshot> {
    return inspectFile(this.fs, this.path, this.maxBytes, signal, this.identityKey);
  }

  private run<T>(operation: () => Promise<T>, unavailable: () => T): Promise<T> {
    if (this.closing) return Promise.resolve(unavailable());
    const next = this.queue.then(operation);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  probe(signal: AbortSignal) {
    return this.run(
      () =>
        withPathLock(this.lockKey, async () => {
          if (signal.aborted) return { status: 'cancelled' as const };
          try {
            const snapshot = await this.inspect(signal);
            if (signal.aborted) return { status: 'cancelled' as const };
            const writable = !this.readOnly && modeIsWritable(snapshot.mode);
            const capabilities: MemoryCapabilities = writable
              ? { get: true, remember: true }
              : { get: true };
            return {
              status: 'ok' as const,
              capabilities,
              revision: snapshot.revision,
            };
          } catch (error) {
            return toMemoryFailure(error);
          }
        }),
      () => ({ status: 'unavailable' as const }),
    );
  }

  get(input: Parameters<MemoryProviderCore['get']>[0]): Promise<TextMemoryReadResult> {
    return this.run(
      () =>
        withPathLock(this.lockKey, async () => {
          if (input.signal.aborted) return { status: 'cancelled' as const };
          try {
            const snapshot = await this.inspect(input.signal);
            if (input.signal.aborted) return { status: 'cancelled' as const };
            const chunks = previewChunks(snapshot.content, filePreviewKind(this.path));
            if (input.itemId !== undefined) {
              const items = selectPreviewItem(chunks, input.itemId, input.limit, input.maxChars);
              if (!items) return { status: 'failed' as const };
              return { status: 'ok' as const, revision: snapshot.revision, items };
            }
            return {
              status: 'ok' as const,
              revision: snapshot.revision,
              items: selectPreviewItems(chunks, input.limit, input.maxChars),
            };
          } catch (error) {
            return toMemoryFailure(error);
          }
        }),
      () => ({ status: 'unavailable' as const }),
    );
  }

  remember(input: Parameters<MemoryProviderCore['remember']>[0]) {
    return this.run(
      () =>
        withPathLock(this.lockKey, async () => {
          if (input.signal.aborted) return { status: 'cancelled' as const };
          if (this.readOnly) return { status: 'unauthorized' as const };
          if (
            !validConfirmedText(input.text) ||
            typeof input.draftId !== 'string' ||
            !input.draftId
          ) {
            return { status: 'failed' as const };
          }
          let snapshot: FileSnapshot;
          try {
            snapshot = await this.inspect(input.signal);
          } catch (error) {
            return toMemoryFailure(error);
          }
          if (input.signal.aborted) return { status: 'cancelled' as const };
          if (!modeIsWritable(snapshot.mode)) return { status: 'unauthorized' as const };
          if (snapshot.revision !== input.expectedRevision) return { status: 'conflict' as const };
          const appendBuffer = Buffer.from(
            appendPayload(snapshot.content, input.text),
            TEXT_MEMORY_ENCODING,
          );
          if (snapshot.bytes.length + appendBuffer.length > this.maxBytes) {
            return { status: 'failed' as const };
          }
          if (input.signal.aborted) return { status: 'cancelled' as const };

          let handle: TextMemoryFileHandle | undefined;
          try {
            try {
              handle = await this.fs.open(this.path, TEXT_MEMORY_APPEND_FLAGS);
            } catch (error) {
              return toMemoryFailure(error);
            }
            let stats;
            try {
              stats = await handle.stat();
            } catch (error) {
              return toMemoryFailure(error);
            }
            if (!stats.isFile() || !matchesSnapshotIdentity(stats, snapshot)) {
              return { status: 'conflict' as const };
            }
            if (!modeIsWritable(stats.mode)) return { status: 'unauthorized' as const };
            let canonicalPath: string;
            try {
              canonicalPath = await this.fs.realpath(this.path);
            } catch (error) {
              return toMemoryFailure(error);
            }
            if (canonicalPath !== snapshot.canonicalPath) {
              return { status: 'conflict' as const };
            }
            let currentBytes: Buffer;
            try {
              currentBytes = await handle.readFile();
            } catch (error) {
              return toMemoryFailure(error);
            }
            if (!currentBytes.equals(snapshot.bytes)) return { status: 'conflict' as const };
            if (input.signal.aborted) return { status: 'cancelled' as const };

            let writeResult: { bytesWritten: number };
            try {
              writeResult = await handle.write(appendBuffer, 0, appendBuffer.length, null);
            } catch {
              return { status: 'unknown' as const };
            }
            if (writeResult.bytesWritten !== appendBuffer.length) {
              return { status: 'unknown' as const };
            }
            try {
              await handle.sync();
            } catch {
              return { status: 'unknown' as const };
            }
            try {
              await handle.close();
              handle = undefined;
            } catch {
              return { status: 'unknown' as const };
            }
            let verified: FileSnapshot;
            try {
              verified = await inspectFile(
                this.fs,
                this.path,
                this.maxBytes,
                undefined,
                snapshot.identityKey,
              );
            } catch {
              return { status: 'unknown' as const };
            }
            const expected = Buffer.concat([snapshot.bytes, appendBuffer]);
            if (!verified.bytes.equals(expected)) {
              return { status: 'unknown' as const };
            }
            return { status: 'saved' as const, revision: verified.revision };
          } finally {
            if (handle) await handle.close().catch(() => undefined);
          }
        }),
      () => ({ status: 'unavailable' as const }),
    );
  }

  close(): Promise<void> {
    return (this.closing ??= (async () => {
      await this.queue;
    })());
  }
}

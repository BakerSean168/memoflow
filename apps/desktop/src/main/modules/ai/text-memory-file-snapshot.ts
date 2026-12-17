import { createHash } from 'node:crypto';
import { constants as fsConstants, promises as nodeFs } from 'node:fs';
import type { Stats } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { TextMemoryError, mapFsError } from './text-memory-errors';
import { TEXT_MEMORY_ENCODING, sliceText } from './text-memory-text';

/**
 * File snapshot and identity boundary for the built-in TXT/Markdown source
 * (#1668 M14).
 *
 * The host alone resolves, opens and re-reads the user file. A snapshot carries
 * the canonical path, the raw bytes, the decoded content and an opaque identity
 * key. The identity is what consent is pinned to: an in-place edit keeps the
 * same dev/ino/birthtime and therefore stays usable with a new revision, while
 * a replaced or recreated path is a different file and must not inherit the
 * earlier grant.
 */
export const TEXT_MEMORY_MAX_FILE_BYTES = 512 * 1024;

const MAX_DISPLAY_NAME_LENGTH = 120;

export interface TextMemoryFileHandle {
  stat(): Promise<Stats>;
  readFile(): Promise<Buffer>;
  write(
    buffer: Buffer,
    offset?: number | null,
    length?: number | null,
    position?: number | null,
  ): Promise<{ bytesWritten: number; buffer: Buffer }>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export interface TextMemoryFileSystem {
  open(path: string, flags: number): Promise<TextMemoryFileHandle>;
  lstat(path: string): Promise<Stats>;
  realpath(path: string): Promise<string>;
}

const defaultFileSystem: TextMemoryFileSystem = {
  async open(path, flags) {
    const handle = await nodeFs.open(path, flags);
    return {
      stat: () => handle.stat(),
      readFile: () => handle.readFile(),
      write: (buffer, offset, length, position) =>
        handle.write(buffer, offset ?? 0, length ?? buffer.length, position ?? null),
      sync: () => handle.sync(),
      close: () => handle.close(),
    };
  },
  lstat: (path) => nodeFs.lstat(path),
  realpath: (path) => nodeFs.realpath(path),
};

/** Test seam for the host filesystem; production uses Node's promises API. */
export function defaultTextMemoryFileSystem(): TextMemoryFileSystem {
  return defaultFileSystem;
}

const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/** Never follow a symlink at the user path; the identity check relies on it. */
export const TEXT_MEMORY_READ_FLAGS = fsConstants.O_RDONLY | noFollow;
export const TEXT_MEMORY_APPEND_FLAGS = fsConstants.O_RDWR | fsConstants.O_APPEND | noFollow;

export interface FileSnapshot {
  readonly canonicalPath: string;
  readonly bytes: Buffer;
  readonly content: string;
  readonly revision: string;
  readonly identityKey: string;
  readonly dev: number;
  readonly ino: number;
  readonly birthtimeMs: number;
  readonly mode: number;
}

export function isSupportedTextMemoryPath(filePath: string): boolean {
  const extension = extname(filePath).toLowerCase();
  return extension === '.txt' || extension === '.md';
}

/** Markdown chunking is chosen by extension, or overridden for plain text. */
export function filePreviewKind(filePath: string): 'markdown' | 'text' {
  return extname(filePath).toLowerCase() === '.md' ? 'markdown' : 'text';
}

export function selectionDisplayName(filePath: string): string {
  const name = basename(filePath).trim();
  return sliceText(name || 'Text file', MAX_DISPLAY_NAME_LENGTH).trim() || 'Text file';
}

export function modeIsWritable(mode: number): boolean {
  return (mode & 0o222) !== 0;
}

/** Decode strictly: a BOM is preserved in the raw bytes but not in the content. */
export function decodeSnapshotBytes(bytes: Buffer): string {
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const payload = hasBom ? bytes.subarray(3) : bytes;
  try {
    return new TextDecoder(TEXT_MEMORY_ENCODING, {
      fatal: true,
      ignoreBOM: true,
    }).decode(payload);
  } catch {
    throw new TextMemoryError('invalid_encoding');
  }
}

/** Stable host-only identity of one file. Never persisted outside the binding store. */
export function fileIdentityKey(canonicalPath: string, stats: Stats): string {
  return createHash('sha256')
    .update(`${canonicalPath}\0${stats.dev}\0${stats.ino}\0${stats.birthtimeMs}`)
    .digest('hex');
}

export function revisionForFile(identityKey: string, bytes: Buffer): string {
  return `file:${createHash('sha256').update(identityKey).update('\0').update(bytes).digest('hex')}`;
}

export function matchesSnapshotIdentity(stats: Stats, snapshot: FileSnapshot): boolean {
  return (
    stats.dev === snapshot.dev &&
    stats.ino === snapshot.ino &&
    stats.birthtimeMs === snapshot.birthtimeMs
  );
}

/**
 * Read one regular file through a no-follow descriptor and prove that the path
 * still names the same file before and after the read. `expectedIdentity` pins
 * a previously authorized file: any replacement fails as a conflict instead of
 * silently reading the new content.
 */
export async function inspectFile(
  fs: TextMemoryFileSystem,
  path: string,
  maxBytes: number,
  signal?: AbortSignal,
  expectedIdentity?: string,
): Promise<FileSnapshot> {
  if (signal?.aborted) throw new TextMemoryError('cancelled');
  let lstat: Stats;
  try {
    lstat = await fs.lstat(path);
  } catch (error) {
    throw mapFsError(error);
  }
  if (lstat.isSymbolicLink()) throw new TextMemoryError('symbolic_link');
  if (!lstat.isFile()) throw new TextMemoryError('not_regular_file');
  if (lstat.size > maxBytes) throw new TextMemoryError('too_large', maxBytes);

  let canonicalPath: string;
  try {
    canonicalPath = await fs.realpath(path);
  } catch (error) {
    throw mapFsError(error);
  }

  let handle: TextMemoryFileHandle;
  try {
    handle = await fs.open(path, TEXT_MEMORY_READ_FLAGS);
  } catch (error) {
    throw mapFsError(error);
  }
  try {
    let stats: Stats;
    try {
      stats = await handle.stat();
    } catch (error) {
      throw mapFsError(error);
    }
    if (stats.isSymbolicLink()) throw new TextMemoryError('symbolic_link');
    if (!stats.isFile()) throw new TextMemoryError('not_regular_file');
    if (
      stats.dev !== lstat.dev ||
      stats.ino !== lstat.ino ||
      stats.birthtimeMs !== lstat.birthtimeMs
    ) {
      throw new TextMemoryError('conflict');
    }
    if (stats.size > maxBytes) throw new TextMemoryError('too_large', maxBytes);
    const identityKey = fileIdentityKey(canonicalPath, stats);
    if (expectedIdentity !== undefined && identityKey !== expectedIdentity) {
      throw new TextMemoryError('conflict');
    }
    let currentLstat: Stats;
    try {
      currentLstat = await fs.lstat(path);
    } catch (error) {
      throw mapFsError(error);
    }
    if (currentLstat.isSymbolicLink()) throw new TextMemoryError('symbolic_link');
    if (
      currentLstat.dev !== lstat.dev ||
      currentLstat.ino !== lstat.ino ||
      currentLstat.birthtimeMs !== lstat.birthtimeMs
    ) {
      throw new TextMemoryError('conflict');
    }
    let bytes: Buffer;
    try {
      bytes = await handle.readFile();
    } catch (error) {
      throw mapFsError(error);
    }
    if (bytes.length > maxBytes) throw new TextMemoryError('too_large', maxBytes);
    const content = decodeSnapshotBytes(bytes);
    return {
      canonicalPath,
      bytes,
      content,
      revision: revisionForFile(identityKey, bytes),
      identityKey,
      dev: stats.dev,
      ino: stats.ino,
      birthtimeMs: stats.birthtimeMs,
      mode: stats.mode,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** One queue per destination so every Agent writing the same file stays serial. */
const pathQueues = new Map<string, Promise<unknown>>();

export function pathLockKey(filePath: string): string {
  const resolved = resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function withPathLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = pathQueues.get(key) ?? Promise.resolve();
  const result = previous.then(operation, operation);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  pathQueues.set(key, tail);
  return result.finally(() => {
    if (pathQueues.get(key) === tail) pathQueues.delete(key);
  });
}

import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as nodeFs } from 'node:fs';
import type { Stats } from 'node:fs';
import { basename, extname, isAbsolute, resolve } from 'node:path';
import {
  MEMORY_MAX_TEXT_CHARS,
  MEMORY_MAX_TTL_MS,
  type MemoryCapabilities,
  type MemoryFailure,
  type MemorySelection,
} from '@memoflow/ai-contracts';
import type { MemoryProviderItem, MemoryProviderPort } from '@memoflow/ai/ports';

export const TEXT_MEMORY_FILE_EXTENSIONS = ['.txt', '.md'] as const;
export const TEXT_MEMORY_ENCODING = 'utf-8' as const;
export const TEXT_MEMORY_MAX_FILE_BYTES = 512 * 1024;

const DEFAULT_PICKER_TTL_MS = MEMORY_MAX_TTL_MS;
const MAX_PREVIEW_ITEMS = 100;
const MAX_DISPLAY_NAME_LENGTH = 120;

export type TextMemoryErrorCode =
  | 'cancelled'
  | 'selection_invalid'
  | 'selection_expired'
  | 'unsupported_type'
  | 'not_found'
  | 'not_regular_file'
  | 'symbolic_link'
  | 'permission_denied'
  | 'too_large'
  | 'invalid_encoding'
  | 'conflict'
  | 'read_only'
  | 'unavailable'
  | 'failed';

const failureStatusByCode: Record<TextMemoryErrorCode, MemoryFailure['status']> = {
  cancelled: 'cancelled',
  selection_invalid: 'unauthorized',
  selection_expired: 'expired',
  unsupported_type: 'failed',
  not_found: 'unavailable',
  not_regular_file: 'failed',
  symbolic_link: 'conflict',
  permission_denied: 'unauthorized',
  too_large: 'failed',
  invalid_encoding: 'failed',
  conflict: 'conflict',
  read_only: 'unauthorized',
  unavailable: 'unavailable',
  failed: 'failed',
};

export class TextMemoryError extends Error {
  constructor(
    readonly code: TextMemoryErrorCode,
    readonly limitBytes?: number,
  ) {
    super(code);
    this.name = 'TextMemoryError';
  }
}

/** Map host-side file errors to the M01 failure union without leaking paths or messages. */
export function toMemoryFailure(error: unknown): MemoryFailure {
  const mapped = error instanceof TextMemoryError ? error : mapFsError(error);
  return { status: failureStatusByCode[mapped.code] };
}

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

const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const READ_FLAGS = fsConstants.O_RDONLY | noFollow;
const APPEND_FLAGS = fsConstants.O_RDWR | fsConstants.O_APPEND | noFollow;

export type TextMemoryProvider = MemoryProviderPort & {
  close(): Promise<void>;
};

export interface TextMemoryFileDialogs {
  showOpenDialog(options: {
    title?: string;
    properties: ['openFile'];
    filters: { name: string; extensions: string[] }[];
  }): Promise<{ canceled: boolean; filePaths: string[] }>;
}

export interface TextMemoryPickOptions {
  readonly title?: string;
  readonly readOnly?: boolean;
  readonly signal?: AbortSignal;
}

export type TextMemoryPickResult =
  | {
      readonly status: 'ok';
      readonly selection: MemorySelection;
      readonly readOnly: boolean;
    }
  | { readonly status: 'cancelled' }
  | {
      readonly status: 'failed';
      readonly code: TextMemoryErrorCode;
      readonly failure: MemoryFailure['status'];
      readonly limitBytes?: number;
    };

/**
 * Host-only file identity. Never serialize this into renderer state, IPC messages,
 * receipts or logs; persist it only through the protected host binding store.
 */
export interface TextMemoryFileTarget {
  readonly identityKey: string;
  readonly path: string;
  readonly displayName: string;
  readonly readOnly: boolean;
  readonly maxBytes: number;
}

export interface TextMemoryFilePickerDeps {
  readonly dialogs: TextMemoryFileDialogs;
  readonly now?: () => number;
  readonly createSelectionId?: () => string;
  readonly selectionTtlMs?: number;
  readonly maxFileBytes?: number;
  readonly fileSystem?: TextMemoryFileSystem;
}

interface PendingSelection {
  readonly path: string;
  readonly displayName: string;
  readonly readOnly: boolean;
  readonly maxBytes: number;
  readonly expiresAt: number;
  readonly identityKey: string;
}

/**
 * Host-owned picker and short-lived grant registry for existing TXT/Markdown files.
 * Callers cannot pass a path in: only the injected native dialog can choose one.
 */
export class TextMemoryFilePicker {
  private readonly dialogs: TextMemoryFileDialogs;
  private readonly now: () => number;
  private readonly createSelectionId: () => string;
  private readonly ttlMs: number;
  private readonly maxBytes: number;
  private readonly fs: TextMemoryFileSystem;
  private readonly selections = new Map<string, PendingSelection>();

  constructor(deps: TextMemoryFilePickerDeps) {
    const ttlMs = deps.selectionTtlMs ?? DEFAULT_PICKER_TTL_MS;
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MEMORY_MAX_TTL_MS) {
      throw new TextMemoryError('failed');
    }
    const maxBytes = deps.maxFileBytes ?? TEXT_MEMORY_MAX_FILE_BYTES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new TextMemoryError('failed');
    }
    this.dialogs = deps.dialogs;
    this.now = deps.now ?? Date.now;
    this.createSelectionId = deps.createSelectionId ?? randomUUID;
    this.ttlMs = ttlMs;
    this.maxBytes = maxBytes;
    this.fs = deps.fileSystem ?? defaultFileSystem;
  }

  async pick(options: TextMemoryPickOptions = {}): Promise<TextMemoryPickResult> {
    if (options.signal?.aborted) return { status: 'cancelled' };
    let chosen: { canceled: boolean; filePaths: string[] };
    try {
      chosen = await this.dialogs.showOpenDialog({
        ...(options.title !== undefined ? { title: options.title } : {}),
        properties: ['openFile'],
        filters: [{ name: 'Text and Markdown', extensions: ['txt', 'md'] }],
      });
    } catch {
      return { status: 'failed', code: 'unavailable', failure: 'unavailable' };
    }
    if (options.signal?.aborted) return { status: 'cancelled' };
    if (chosen.canceled || chosen.filePaths.length === 0) return { status: 'cancelled' };
    if (chosen.filePaths.length !== 1) {
      return { status: 'failed', code: 'selection_invalid', failure: 'unauthorized' };
    }

    try {
      const filePath = chosen.filePaths[0];
      if (!isAbsolute(filePath)) throw new TextMemoryError('selection_invalid');
      if (!isSupportedTextMemoryPath(filePath)) throw new TextMemoryError('unsupported_type');
      const snapshot = await inspectFile(this.fs, filePath, this.maxBytes, options.signal);
      if (options.signal?.aborted) return { status: 'cancelled' };
      const issuedAt = Math.floor(this.now());
      const selectionId = this.createSelectionId();
      const displayName = selectionDisplayName(filePath);
      const readOnly = options.readOnly === true || !modeIsWritable(snapshot.mode);
      this.selections.set(selectionId, {
        path: filePath,
        displayName,
        readOnly,
        maxBytes: this.maxBytes,
        expiresAt: issuedAt + this.ttlMs,
        identityKey: snapshot.identityKey,
      });
      return {
        status: 'ok',
        selection: { selectionId, displayName, issuedAt, expiresAt: issuedAt + this.ttlMs },
        readOnly,
      };
    } catch (error) {
      if (
        options.signal?.aborted ||
        (error instanceof TextMemoryError && error.code === 'cancelled')
      ) {
        return { status: 'cancelled' };
      }
      if (error instanceof TextMemoryError) {
        return {
          status: 'failed',
          code: error.code,
          failure: failureStatusByCode[error.code],
          ...(error.limitBytes !== undefined ? { limitBytes: error.limitBytes } : {}),
        };
      }
      return { status: 'failed', code: 'failed', failure: 'failed' };
    }
  }

  /** Resolve a live grant for binding or provider creation. Host-only result. */
  async resolve(
    selectionId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<TextMemoryFileTarget> {
    if (options.signal?.aborted) throw new TextMemoryError('cancelled');
    const record = this.selections.get(selectionId);
    if (!record) throw new TextMemoryError('selection_invalid');
    if (Math.floor(this.now()) >= record.expiresAt) {
      this.selections.delete(selectionId);
      throw new TextMemoryError('selection_expired');
    }
    const snapshot = await inspectFile(
      this.fs,
      record.path,
      record.maxBytes,
      options.signal,
      record.identityKey,
    );
    if (options.signal?.aborted) throw new TextMemoryError('cancelled');
    return {
      path: record.path,
      identityKey: record.identityKey,
      displayName: record.displayName,
      readOnly: record.readOnly || !modeIsWritable(snapshot.mode),
      maxBytes: record.maxBytes,
    };
  }

  async open(
    selectionId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<TextMemoryProvider> {
    const target = await this.resolve(selectionId, options);
    return createTextMemoryFileProvider({
      path: target.path,
      identityKey: target.identityKey,
      readOnly: target.readOnly,
      maxBytes: target.maxBytes,
      fileSystem: this.fs,
    });
  }

  release(selectionId: string): void {
    this.selections.delete(selectionId);
  }

  /** Only releases pending grants; user files and open providers are untouched. */
  close(): void {
    this.selections.clear();
  }
}

export interface TextMemoryFileProviderOptions {
  readonly identityKey?: string;
  /** Must be an absolute host-resolved path from the picker or protected host binding store. */
  readonly path: string;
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
  const core = new TextMemoryFileProviderCore(
    options.path,
    options.readOnly === true,
    maxBytes,
    options.fileSystem ?? defaultFileSystem,
    options.identityKey,
  );
  return exposeProvider(core, options.readOnly === true);
}

export interface UserTextMemoryProviderOptions {
  readonly text: string;
  readonly readOnly?: boolean;
  readonly maxBytes?: number;
  readonly persist?: (state: {
    readonly text: string;
    readonly revision: string;
  }) => void | Promise<void>;
}

/** In-memory user text source. Hosts may inject `persist` for durable appends. */
export function createUserTextMemoryProvider(
  options: UserTextMemoryProviderOptions,
): TextMemoryProvider {
  const maxBytes = options.maxBytes ?? TEXT_MEMORY_MAX_FILE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new TextMemoryError('failed');
  if (typeof options.text !== 'string' || !isWellFormedText(options.text)) {
    throw new TextMemoryError('invalid_encoding');
  }
  if (Buffer.byteLength(options.text, TEXT_MEMORY_ENCODING) > maxBytes) {
    throw new TextMemoryError('too_large', maxBytes);
  }
  const core = new UserTextMemoryProviderCore(
    options.text,
    options.readOnly === true,
    maxBytes,
    options.persist,
  );
  return exposeProvider(core, options.readOnly === true);
}

interface MemoryProviderCore {
  probe(signal: AbortSignal): Promise<
    | MemoryFailure
    | {
        status: 'ok';
        capabilities: MemoryCapabilities;
        revision: string;
      }
  >;
  get(input: {
    signal: AbortSignal;
    limit: number;
    maxChars: number;
    itemId?: string;
  }): Promise<TextMemoryReadResult>;
  remember(input: {
    signal: AbortSignal;
    text: string;
    expectedRevision: string;
    draftId: string;
  }): Promise<MemoryFailure | { status: 'saved'; revision: string } | { status: 'unknown' }>;
  close(): Promise<void>;
}

function exposeProvider(core: MemoryProviderCore, readOnly: boolean): TextMemoryProvider {
  const base = {
    probe: (signal: AbortSignal) => core.probe(signal),
    get: (input: Parameters<MemoryProviderCore['get']>[0]) => core.get(input),
    close: () => core.close(),
  };
  return readOnly
    ? base
    : {
        ...base,
        remember: (input: Parameters<MemoryProviderCore['remember']>[0]) => core.remember(input),
      };
}

type TextMemoryReadResult =
  | MemoryFailure
  | {
      status: 'ok';
      revision: string;
      items: readonly MemoryProviderItem[];
    };

class TextMemoryFileProviderCore implements MemoryProviderCore {
  private readonly path: string;
  private readonly readOnly: boolean;
  private readonly lockKey: string;
  private readonly maxBytes: number;
  private readonly fs: TextMemoryFileSystem;
  private closing?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    path: string,
    readOnly: boolean,
    maxBytes: number,
    fs: TextMemoryFileSystem,
    private readonly expectedIdentity?: string,
  ) {
    this.path = path;
    this.readOnly = readOnly;
    this.maxBytes = maxBytes;
    this.fs = fs;
    const resolved = resolve(path);
    this.lockKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  private inspect(signal: AbortSignal) {
    return inspectFile(this.fs, this.path, this.maxBytes, signal, this.expectedIdentity);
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
              const selected = chunks.find((chunk) => chunk.id === input.itemId);
              if (!selected) return { status: 'failed' as const };
              const budget = previewBudget(input.maxChars);
              const text = budget > 0 && input.limit > 0 ? sliceText(selected.text, budget) : '';
              const items: MemoryProviderItem[] = text
                ? [{ id: selected.id, text, truncated: selected.text.length > text.length }]
                : [];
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
              handle = await this.fs.open(this.path, APPEND_FLAGS);
            } catch (error) {
              return toMemoryFailure(error);
            }
            let stats: Stats;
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

class UserTextMemoryProviderCore implements MemoryProviderCore {
  private text: string;
  private revision: string;
  private readonly readOnly: boolean;
  private readonly maxBytes: number;
  private readonly persist:
    | ((state: { readonly text: string; readonly revision: string }) => void | Promise<void>)
    | undefined;
  private closing?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    text: string,
    readOnly: boolean,
    maxBytes: number,
    persist:
      | ((state: { readonly text: string; readonly revision: string }) => void | Promise<void>)
      | undefined,
  ) {
    this.text = text;
    this.revision = textRevision(text);
    this.readOnly = readOnly;
    this.maxBytes = maxBytes;
    this.persist = persist;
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
    return this.run<Awaited<ReturnType<MemoryProviderCore['probe']>>>(
      async () => {
        if (signal.aborted) return { status: 'cancelled' as const };
        const capabilities: MemoryCapabilities = this.readOnly
          ? { get: true }
          : { get: true, remember: true };
        return { status: 'ok' as const, capabilities, revision: this.revision };
      },
      () => ({ status: 'unavailable' as const }),
    );
  }

  get(input: Parameters<MemoryProviderCore['get']>[0]): Promise<TextMemoryReadResult> {
    return this.run<TextMemoryReadResult>(
      async () => {
        if (input.signal.aborted) return { status: 'cancelled' as const };
        const chunks = previewChunks(this.text, 'text');
        if (input.itemId !== undefined) {
          const selected = chunks.find((chunk) => chunk.id === input.itemId);
          if (!selected) return { status: 'failed' as const };
          const budget = previewBudget(input.maxChars);
          const text = budget > 0 && input.limit > 0 ? sliceText(selected.text, budget) : '';
          const items: MemoryProviderItem[] = text
            ? [{ id: selected.id, text, truncated: selected.text.length > text.length }]
            : [];
          return { status: 'ok' as const, revision: this.revision, items };
        }
        return {
          status: 'ok' as const,
          revision: this.revision,
          items: selectPreviewItems(chunks, input.limit, input.maxChars),
        };
      },
      () => ({ status: 'unavailable' as const }),
    );
  }

  remember(input: Parameters<MemoryProviderCore['remember']>[0]) {
    return this.run<Awaited<ReturnType<MemoryProviderCore['remember']>>>(
      async () => {
        if (input.signal.aborted) return { status: 'cancelled' as const };
        if (this.readOnly) return { status: 'unauthorized' as const };
        if (
          !validConfirmedText(input.text) ||
          typeof input.draftId !== 'string' ||
          !input.draftId
        ) {
          return { status: 'failed' as const };
        }
        if (this.revision !== input.expectedRevision) return { status: 'conflict' as const };
        const next = this.text + appendPayload(this.text, input.text);
        if (Buffer.byteLength(next, TEXT_MEMORY_ENCODING) > this.maxBytes) {
          return { status: 'failed' as const };
        }
        const revision = textRevision(next);
        if (this.persist) {
          try {
            await this.persist({ text: next, revision });
          } catch {
            return { status: 'unknown' as const };
          }
        }
        this.text = next;
        this.revision = revision;
        return { status: 'saved' as const, revision };
      },
      () => ({ status: 'unavailable' as const }),
    );
  }

  close(): Promise<void> {
    return (this.closing ??= (async () => {
      await this.queue;
    })());
  }
}

interface FileSnapshot {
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

function isSupportedTextMemoryPath(filePath: string): boolean {
  const extension = extname(filePath).toLowerCase();
  return extension === '.txt' || extension === '.md';
}

function filePreviewKind(filePath: string): 'markdown' | 'text' {
  return extname(filePath).toLowerCase() === '.md' ? 'markdown' : 'text';
}

function selectionDisplayName(filePath: string): string {
  const name = basename(filePath).trim();
  return sliceText(name || 'Text file', MAX_DISPLAY_NAME_LENGTH).trim() || 'Text file';
}

function modeIsWritable(mode: number): boolean {
  return (mode & 0o222) !== 0;
}

function nodeFsCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function mapFsError(error: unknown): TextMemoryError {
  if (error instanceof TextMemoryError) return error;
  const code = nodeFsCode(error);
  if (code === 'ENOENT' || code === 'ENOTDIR') return new TextMemoryError('not_found');
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return new TextMemoryError('permission_denied');
  }
  if (code === 'ELOOP') return new TextMemoryError('symbolic_link');
  if (code === 'EISDIR') return new TextMemoryError('not_regular_file');
  if (code === 'EMFILE' || code === 'ENFILE') return new TextMemoryError('unavailable');
  return new TextMemoryError('failed');
}

function decodeSnapshotBytes(bytes: Buffer): string {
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

function revisionForFile(identityKey: string, bytes: Buffer): string {
  return `file:${createHash('sha256').update(identityKey).update('\0').update(bytes).digest('hex')}`;
}

function textRevision(text: string): string {
  return `text:${createHash('sha256').update(text).digest('hex')}`;
}

function matchesSnapshotIdentity(stats: Stats, snapshot: FileSnapshot): boolean {
  return (
    stats.dev === snapshot.dev &&
    stats.ino === snapshot.ino &&
    stats.birthtimeMs === snapshot.birthtimeMs
  );
}

async function inspectFile(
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
    handle = await fs.open(path, READ_FLAGS);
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
    const identityKey = createHash('sha256')
      .update(`${canonicalPath}\0${stats.dev}\0${stats.ino}\0${stats.birthtimeMs}`)
      .digest('hex');
    if (expectedIdentity !== undefined && identityKey !== expectedIdentity)
      throw new TextMemoryError('conflict');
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

const pathQueues = new Map<string, Promise<unknown>>();

function withPathLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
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

function isWellFormedText(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** Slice by UTF-16 budget without leaving a lone surrogate at the cut. */
function sliceText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const sliced = text.slice(0, maxChars);
  const last = sliced.charCodeAt(sliced.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced;
}

function validConfirmedText(text: string): boolean {
  return (
    typeof text === 'string' &&
    text.trim().length > 0 &&
    text.length <= MEMORY_MAX_TEXT_CHARS &&
    isWellFormedText(text)
  );
}

function newlineStyle(content: string): '\r\n' | '\n' {
  const match = content.match(/\r\n|\n/u);
  return match?.[0] === '\r\n' ? '\r\n' : '\n';
}

function normalizeNewlines(text: string, style: '\r\n' | '\n'): string {
  return text.replace(/\r\n|\r|\n/gu, style);
}

/** Only append the confirmed text and the single separator required by the existing format. */
function appendPayload(content: string, text: string): string {
  const style = newlineStyle(content);
  const normalized = normalizeNewlines(text, style);
  const separator = content.length > 0 && !/(?:\r|\n)$/u.test(content) ? style : '';
  return separator + normalized;
}

interface PreviewChunk {
  readonly id: string;
  readonly text: string;
}

function splitRawLines(content: string): string[] {
  if (!content) return [];
  return content.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
}

function stripLineEnding(line: string): string {
  return line.replace(/\r?\n$/u, '');
}

function chunkMarkdownPreview(content: string): string[] {
  const lines = splitRawLines(content);
  if (!lines.length) return [];
  const chunks: string[] = [];
  const push = (start: number, end: number) => {
    const text = lines.slice(start, end).join('');
    if (text.trim()) chunks.push(text);
  };

  let bodyStart = 0;
  if (stripLineEnding(lines[0]) === '---') {
    for (let index = 1; index < lines.length; index++) {
      const line = stripLineEnding(lines[index]);
      if (line === '---' || line === '...') {
        push(0, index + 1);
        bodyStart = index + 1;
        break;
      }
    }
  }

  let start = bodyStart;
  let fence = '';
  for (let index = bodyStart; index < lines.length; index++) {
    const line = stripLineEnding(lines[index]);
    const marker = line.match(/^\s*(`{3,}|~{3,})/u);
    if (marker) {
      if (!fence) fence = marker[1][0];
      else if (marker[1][0] === fence) fence = '';
      continue;
    }
    if (fence) continue;
    if (/^(#{1,6})\s+(.+)$/u.test(line)) {
      push(start, index);
      start = index;
    }
  }
  push(start, lines.length);
  return chunks;
}

function chunkPlainPreview(content: string): string[] {
  const lines = splitRawLines(content);
  if (!lines.length) return [];
  const chunks: string[] = [];
  const push = (start: number, end: number) => {
    const text = lines.slice(start, end).join('');
    if (text.trim()) chunks.push(text);
  };
  let start = 0;
  for (let index = 0; index < lines.length; index++) {
    if (stripLineEnding(lines[index]).trim() !== '') continue;
    let next = index + 1;
    while (next < lines.length && stripLineEnding(lines[next]).trim() === '') next++;
    if (
      next < lines.length &&
      lines.slice(start, index).some((line) => stripLineEnding(line).trim() !== '')
    ) {
      push(start, next);
      start = next;
    }
    index = next - 1;
  }
  push(start, lines.length);
  return chunks;
}

function previewChunks(content: string, kind: 'markdown' | 'text'): PreviewChunk[] {
  const texts = kind === 'markdown' ? chunkMarkdownPreview(content) : chunkPlainPreview(content);
  return texts.map((text, index) => ({ id: `chunk-${index}`, text }));
}

function previewBudget(maxChars: number): number {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return 0;
  return Math.trunc(maxChars);
}

function selectPreviewItems(
  chunks: readonly PreviewChunk[],
  limit: number,
  maxChars: number,
): MemoryProviderItem[] {
  const maxItems = Number.isFinite(limit)
    ? Math.max(0, Math.min(Math.trunc(limit), MAX_PREVIEW_ITEMS))
    : 0;
  let remaining = previewBudget(maxChars);
  const items: MemoryProviderItem[] = [];
  let consumed = 0;
  for (const chunk of chunks) {
    if (items.length >= maxItems || remaining <= 0) break;
    const text = sliceText(chunk.text, remaining);
    if (!text) break;
    items.push({
      id: chunk.id,
      text,
      truncated: text.length < chunk.text.length,
    });
    remaining -= text.length;
    consumed += 1;
  }
  if (items.length > 0 && consumed < chunks.length) {
    const last = items[items.length - 1];
    items[items.length - 1] = { ...last, truncated: true };
  }
  return items;
}

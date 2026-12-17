import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  MEMORY_MAX_TTL_MS,
  type MemoryFailure,
  type MemorySelection,
} from '@memoflow/ai-contracts';
import {
  failureStatusByCode,
  TextMemoryError,
  type TextMemoryErrorCode,
} from './text-memory-errors';
import {
  TEXT_MEMORY_MAX_FILE_BYTES,
  defaultTextMemoryFileSystem,
  inspectFile,
  isSupportedTextMemoryPath,
  modeIsWritable,
  selectionDisplayName,
  type TextMemoryFileSystem,
} from './text-memory-file-snapshot';
import { createTextMemoryFileProvider } from './text-memory-file-provider';
import type { TextMemoryProvider } from './text-memory-port';

/**
 * Host-owned picker and short-lived grant registry for existing TXT/Markdown
 * files (#1643 M06, split in #1668 M14).
 *
 * Callers cannot pass a path in: only the injected native dialog can choose one.
 * A grant remembers the file identity observed at pick time, so replacing the
 * file between pick and bind fails as a conflict instead of inheriting consent.
 */
const DEFAULT_PICKER_TTL_MS = MEMORY_MAX_TTL_MS;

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
  readonly path: string;
  readonly displayName: string;
  readonly readOnly: boolean;
  readonly maxBytes: number;
  /** Opaque identity of the file the user actually selected. */
  readonly identityKey: string;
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
    this.fs = deps.fileSystem ?? defaultTextMemoryFileSystem();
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

  /**
   * Resolve a live grant for binding or provider creation. The file must still
   * be the exact file that was picked; an in-place edit is allowed and simply
   * yields a new revision later.
   */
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
      displayName: record.displayName,
      readOnly: record.readOnly || !modeIsWritable(snapshot.mode),
      maxBytes: record.maxBytes,
      identityKey: record.identityKey,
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

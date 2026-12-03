import type { ArchiveManifest } from '@memoflow/data-portability-contracts';
import type { ArchiveLineV1 } from '@memoflow/ai-contracts/portable-messages-archive';

/** Batch callers pass raw text content. */
export interface BatchMessage {
  readonly id: string;
  readonly content: string;
  readonly role: string;
  readonly type: string;
  /** Requested wall-clock time in epoch milliseconds. */
  readonly createdAt: number;
}

export interface BatchWriteResult {
  readonly written: number;
  readonly messages: readonly { readonly id: string; readonly createdAt: Date }[];
}

export interface AiThreadInsert {
  readonly id: string;
  readonly resourceId: string;
  readonly title: string;
  /** Retained thread metadata is always the empty object for imported threads. */
  readonly metadata: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface AiStoredThreadRow {
  readonly id: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AiStoredMessageRow {
  readonly id: string;
  readonly role: string;
  readonly type: string;
  readonly content: string;
  readonly createdAt: Date;
}

/**
 * Raw-SQL access to the retained transcript archive. Read methods are shared by
 * the export reader and the commit-time readback; write methods delegate to the
 * shared import invariants.
 */
export interface AiMessageStore {
  readThread(id: string): Promise<{ readonly id: string; readonly resourceId: string } | null>;
  insertThread(input: AiThreadInsert): Promise<void>;
  writeMessages(input: {
    readonly threadId: string;
    readonly resourceId: string;
    readonly messages: readonly BatchMessage[];
  }): Promise<number>;
  readThreadMessages(threadId: string): Promise<AiStoredMessageRow[]>;
  readConversationName(identityId: string, id: string): Promise<string | null>;
  listOwnedThreadIds(identityId: string): Promise<string[]>;
  listLiveThreads(identityId: string): Promise<AiStoredThreadRow[]>;
}

export type AiMessageImportPort = AiMessageStore;

export interface AiMessageArchiveView {
  readonly manifest: ArchiveManifest;
  /** Thread line followed by that thread's message lines, refs sorted. */
  readonly lines: readonly ArchiveLineV1[];
  readonly threadIds: readonly string[];
}

export interface AiMessageArchiveReadOptions {
  /**
   * `auto` is the export path; `readback` is the commit-time L3 path and fails
   * unless at least one imported conversation reference is bound.
   */
  readonly mode?: 'auto' | 'readback';
  readonly resolveExportReference: (threadId: string) => string;
  readonly isImportedThread: (threadId: string, ref: string) => boolean;
}

export interface AiMessageExportReader {
  readArchive(
    identityId: string,
    options: AiMessageArchiveReadOptions,
  ): Promise<AiMessageArchiveView>;
}


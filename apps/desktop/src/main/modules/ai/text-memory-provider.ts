/**
 * Built-in memory sources: TXT/Markdown file and plain text (#1643 M06).
 *
 * Split into focused modules in #1668 (M14) — picker/authorization, file
 * snapshot/identity, preview/budget, confirmed append, plain-text adapter and
 * the staged-text handoff to the memory service — while this file stays the
 * single stable entrypoint so callers and ports do not change.
 *
 * Boundaries kept on purpose:
 * - File identity, permissions, revision, size cap and the write queue stay
 *   host-side; the renderer never sees a path or an identity key.
 * - Markdown previews reuse the shared M13 parser; plain text is never parsed
 *   as Markdown.
 * - Confirmed writes append in place. User files are never replaced, and the
 *   host's own configuration files use a separate atomic-replace path.
 */
export {
  TextMemoryError,
  failureStatusByCode,
  mapFsError,
  nodeFsCode,
  toMemoryFailure,
  type TextMemoryErrorCode,
} from './text-memory-errors';

export {
  TEXT_MEMORY_MAX_FILE_BYTES,
  defaultTextMemoryFileSystem,
  decodeSnapshotBytes,
  fileIdentityKey,
  filePreviewKind,
  inspectFile,
  isSupportedTextMemoryPath,
  modeIsWritable,
  pathLockKey,
  revisionForFile,
  selectionDisplayName,
  withPathLock,
  type FileSnapshot,
  type TextMemoryFileHandle,
  type TextMemoryFileSystem,
} from './text-memory-file-snapshot';

export {
  appendPayload,
  isWellFormedText,
  sliceText,
  TEXT_MEMORY_ENCODING,
  textRevision,
} from './text-memory-text';

export {
  previewBudget,
  previewChunks,
  selectPreviewItem,
  selectPreviewItems,
} from './text-memory-preview';

export {
  createTextMemoryFileProvider,
  type TextMemoryFileProviderOptions,
} from './text-memory-file-provider';

export {
  createUserTextMemoryProvider,
  type UserTextMemoryProviderOptions,
} from './text-memory-user-provider';

export {
  TextMemoryFilePicker,
  type TextMemoryFileDialogs,
  type TextMemoryFilePickerDeps,
  type TextMemoryFileTarget,
  type TextMemoryPickOptions,
  type TextMemoryPickResult,
} from './text-memory-file-picker';

export { exposeProvider, validConfirmedText, type TextMemoryProvider } from './text-memory-port';

export {
  removeStagedTextFile,
  stageTextFile,
  type StagedTextFile,
  type StagedTextFileOptions,
} from './text-memory-staged-text';

/** Accepted file extensions for the built-in file source. */
export const TEXT_MEMORY_FILE_EXTENSIONS = ['.txt', '.md'] as const;

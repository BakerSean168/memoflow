import type { MemoryFailure } from '@memoflow/ai-contracts';

/**
 * Host-side failure vocabulary for the built-in TXT/Markdown and plain-text
 * memory sources (#1643 M06, #1668 M14).
 *
 * The host never forwards filesystem messages, paths or errno values to the
 * renderer: every error collapses into one of these codes, and this module is
 * the single place that maps them onto the M01 `MemoryFailure` union.
 */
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

export const failureStatusByCode: Record<TextMemoryErrorCode, MemoryFailure['status']> = {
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

export function nodeFsCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export function mapFsError(error: unknown): TextMemoryError {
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
